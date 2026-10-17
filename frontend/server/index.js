const express = require('express');
const cors = require('cors');

const {
  SOURCE_URL,
  normalizePlateInput,
  isValidPlate,
  parsePlateHtml,
} = require('./plateScraper.js');

const {
  PlateFetchError,
  fetchPlateHtml,
  fetchAssetAsDataUri,
  warmup,
  closeBrowser,
  browserMode,
} = require('./plateFetcher.js');

const {
  PlateApiError,
  isPlateApiConfigured,
  fetchPlateFromApi,
  fetchApiBalance,
} = require('./plateApiProvider.js');

const app = express();

// Origens permitidas (separadas por vírgula). Padrão: GitHub Pages do projeto.
const allowedOrigins = (
  process.env.ALLOWED_ORIGINS || 'https://mariobignami.github.io'
)
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
}));

app.use(express.json());

const PORT = process.env.PORT || 3001;

// Como a placa é consultada:
//   api    -> API dedicada (sem navegador, sem proxy). Requer PLATE_API_TOKEN.
//   scrape -> navegador headless resolvendo o Cloudflare (caminho antigo).
//   auto   -> usa a API quando houver token; senão, cai no scraping. (padrão)
const PLATE_PROVIDER = String(process.env.PLATE_PROVIDER || 'auto').toLowerCase();

function resolvePlateProvider() {
  if (PLATE_PROVIDER === 'api') return 'api';
  if (PLATE_PROVIDER === 'scrape') return 'scrape';
  return isPlateApiConfigured() ? 'api' : 'scrape';
}

// Cache em memória: evita abrir o navegador remoto para a mesma placa em
// consultas repetidas. Os dados de veículo praticamente não mudam e os valores
// FIPE são atualizados mensalmente, então um TTL longo é seguro.
const CACHE_TTL_MS = Number(process.env.PLATE_CACHE_TTL_MS || 6 * 60 * 60 * 1000);
const CACHE_MAX_ENTRIES = Number(process.env.PLATE_CACHE_MAX_ENTRIES || 200);
const cache = new Map();

function readCache(plate) {
  const entry = cache.get(plate);
  if (!entry) return null;

  if (Date.now() - entry.storedAt > CACHE_TTL_MS) {
    cache.delete(plate);
    return null;
  }

  return entry.payload;
}

function writeCache(plate, payload) {
  cache.set(plate, { storedAt: Date.now(), payload });

  while (cache.size > CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
}

/**
 * Traduz os erros dos dois caminhos (API e scraping) em respostas HTTP.
 * Fica num só lugar para os dois providers responderem de forma consistente.
 */
function respondPlateError(res, error, { provider } = {}) {
  console.error('[plate-proxy] ERRO NA CONSULTA:', {
    provider,
    name: error?.name,
    code: error?.code,
    message: error?.message,
    meta: error?.meta,
  });

  // ---------- caminho por API de placa ----------
  if (error instanceof PlateApiError) {
    const mapa = {
      INVALID_PLATE: [
        400,
        'INVALID_PLATE',
        'Placa inválida. Use um formato válido, como ABC1234 ou ABC1D23.',
      ],
      PLATE_NOT_FOUND: [404, 'PLATE_NOT_FOUND', 'Placa não encontrada na fonte de dados.'],
      PLATE_API_NOT_CONFIGURED: [
        503,
        'PLATE_API_NOT_CONFIGURED',
        'O serviço de consulta de placa não está configurado no servidor.',
      ],
      PLATE_API_UNAUTHORIZED: [
        500,
        'PLATE_API_UNAUTHORIZED',
        'O serviço de consulta de placa está com credenciais inválidas. Avise o suporte.',
      ],
      PLATE_API_RATE_LIMITED: [
        429,
        'PLATE_API_RATE_LIMITED',
        'O limite de consultas foi atingido. Tente novamente mais tarde.',
      ],
      PLATE_API_TIMEOUT: [
        504,
        'PLATE_API_TIMEOUT',
        'A consulta demorou mais do que o esperado. Tente novamente.',
      ],
    };

    const [status, code, message] = mapa[error.code] || [
      503,
      'PLATE_API_UNAVAILABLE',
      'Falha ao consultar o serviço de placa. Verifique a conexão e tente novamente.',
    ];

    return res.status(status).json({
      error: { code, message },
      diagnostic: { provider: 'api', details: error.meta || null },
    });
  }

  // ---------- caminho por scraping (navegador headless) ----------
  const isPlateFetchError = error instanceof PlateFetchError;

  if (isPlateFetchError && error.code === 'SOURCE_RATE_LIMITED') {
    return res.status(429).json({
      error: {
        code: 'SOURCE_RATE_LIMITED',
        message:
          'A fonte limitou temporariamente as consultas. Aguarde alguns minutos e tente novamente.',
      },
      diagnostic: {
        details: error.meta || null,
      },
    });
  }

  if (isPlateFetchError && error.code === 'SOURCE_BLOCKED') {
    return res.status(503).json({
      error: {
        code: 'SOURCE_BLOCKED',
        message:
          'A fonte de dados está bloqueando as consultas automáticas (Cloudflare). Tente novamente em instantes.',
      },

      diagnostic: {
        source: SOURCE_URL,
        details: error.meta || null,
      },
    });
  }

  if (isPlateFetchError && error.code === 'BROWSER_UNAVAILABLE') {
    return res.status(500).json({
      error: {
        code: 'BROWSER_UNAVAILABLE',
        message:
          'O servidor não conseguiu iniciar o navegador necessário para consultar a placa.',
      },

      diagnostic: {
        details: error.meta || null,
      },
    });
  }

  const isTimeout =
    error?.name === 'AbortError' ||
    (isPlateFetchError && error.code === 'SOURCE_TIMEOUT');

  return res.status(503).json({
    error: {
      code: isTimeout ? 'SOURCE_TIMEOUT' : 'SOURCE_UNAVAILABLE',

      message: isTimeout
        ? 'A consulta demorou mais do que o esperado. Tente novamente.'
        : 'Falha ao consultar a fonte de dados. Verifique a conexão e tente novamente.',
    },

    diagnostic: {
      details: error?.meta || null,
    },
  });
}

app.get('/', (_req, res) => {
  const provider = resolvePlateProvider();

  res.json({
    status: 'ok',
    service: 'fipefacil-api',
    diagnostic: true,
    source: SOURCE_URL,
    plateProvider: provider,
    plateApiConfigured: isPlateApiConfigured(),
    // Só faz sentido no caminho de scraping: é ele que abre um navegador.
    browserMode: provider === 'scrape' ? browserMode() : 'não usado (provider api)',
  });
});

// Pré-aquecimento: abre o navegador enquanto o usuário ainda está digitando,
// para a consulta em si não pagar os ~5s de abertura da sessão.
// No caminho por API não existe sessão para preparar, então é um no-op.
app.get('/api/warmup', async (_req, res) => {
  if (resolvePlateProvider() === 'api') {
    return res.json({ status: 'ok', provider: 'api', warmed: false, reason: 'not_needed' });
  }

  try {
    const result = await warmup();
    return res.json({ status: 'ok', ...result });
  } catch (error) {
    console.warn('[plate-proxy] Warmup falhou:', error?.message);
    return res.status(503).json({
      status: 'error',
      code: error?.code || 'WARMUP_FAILED',
      message: error?.message,
    });
  }
});

// Monitoramento do consumo do plano da API de placa (quantas consultas restam).
app.get('/api/quota', async (_req, res) => {
  if (!isPlateApiConfigured()) {
    return res.status(503).json({
      error: {
        code: 'PLATE_API_NOT_CONFIGURED',
        message: 'O serviço de consulta de placa não está configurado no servidor.',
      },
    });
  }

  try {
    const saldo = await fetchApiBalance();
    return res.json({ status: 'ok', remaining: saldo.remaining });
  } catch (error) {
    return res.status(error?.code === 'PLATE_API_UNAUTHORIZED' ? 500 : 503).json({
      error: {
        code: error?.code || 'PLATE_API_UNAVAILABLE',
        message: error?.message || 'Não foi possível consultar o saldo do plano.',
      },
    });
  }
});

// Cache dos logos (data URI) por URL, para não baixar de novo a cada consulta.
const logoCache = new Map();

async function resolveBrandLogo(url) {
  if (!url) return '';
  if (url.startsWith('data:')) return url;
  if (logoCache.has(url)) return logoCache.get(url);

  const dataUri = await fetchAssetAsDataUri(url);
  if (dataUri) logoCache.set(url, dataUri);

  return dataUri || '';
}

app.get('/api/placa', async (req, res) => {
  const normalizedPlate = normalizePlateInput(req.query?.placa);

  if (!isValidPlate(normalizedPlate)) {
    return res.status(400).json({
      error: {
        code: 'INVALID_PLATE',
        message:
          'Placa inválida. Use um formato válido, como ABC1234 ou ABC1D23.',
      },
    });
  }

  const cached = readCache(normalizedPlate);
  if (cached) {
    console.log(`[plate-proxy] Placa ${normalizedPlate} respondida via cache.`);
    return res.json({ ...cached, meta: { ...cached.meta, cached: true } });
  }

  const provider = resolvePlateProvider();

  // ---------- caminho rápido: API dedicada (sem navegador, sem proxy) ----------
  if (provider === 'api') {
    console.log(
      `[plate-proxy] Nova consulta | provider=api | placa=${normalizedPlate}`
    );

    try {
      const payload = await fetchPlateFromApi(normalizedPlate);
      writeCache(normalizedPlate, payload);

      console.log(
        `[plate-proxy] Consulta concluída via API em ${payload.meta?.durationMs ?? '?'} ms.`
      );

      return res.json(payload);
    } catch (error) {
      return respondPlateError(res, error, { provider: 'api' });
    }
  }

  // ---------- caminho antigo: scraping com navegador headless ----------
  console.log('========================================');
  console.log('[plate-proxy] Nova consulta');
  console.log('[plate-proxy] Placa:', normalizedPlate);
  console.log('[plate-proxy] Fonte:', SOURCE_URL);
  console.log('========================================');

  const startedAt = Date.now();

  try {
    const fetched = await fetchPlateHtml(normalizedPlate);

    const durationMs = Date.now() - startedAt;

    console.log('[plate-proxy] Estratégia usada:', fetched.via);
    console.log('[plate-proxy] HTTP status:', fetched.status);
    console.log('[plate-proxy] Tamanho da resposta:', fetched.html.length);
    console.log('[plate-proxy] Tentativas:', JSON.stringify(fetched.attempts));
    console.log(`[plate-proxy] Tempo total: ${durationMs} ms`);

    const parsed = parsePlateHtml(
      fetched.html,
      normalizedPlate
    );

    console.log(
      '[plate-proxy] Parser result:',
      parsed.type
    );

    if (parsed.type === 'not_found') {
      return res.status(404).json({
        error: {
          code: 'PLATE_NOT_FOUND',
          message: parsed.message,
        },
      });
    }

    if (parsed.type === 'selector_changed') {
      return res.status(502).json({
        error: {
          code: 'SCRAPING_PARSER_ERROR',
          message:
            'Não conseguimos interpretar os dados da fonte agora. Tente novamente mais tarde.',
        },

        meta: {
          source: SOURCE_URL,
          queriedAt: new Date().toISOString(),
          warnings: parsed.warnings || [],
        },
      });
    }

    const payload = {
      ...parsed.data,
      meta: {
        ...parsed.data.meta,
        fetchStrategy: fetched.via,
        durationMs,
        cached: false,
      },
    };

    // O logo da marca vem embutido (data URI): o app não precisa pedir a
    // imagem ao domínio da fonte, que é protegido pelo Cloudflare.
    if (payload.vehicle?.brandLogo) {
      const embutido = await resolveBrandLogo(payload.vehicle.brandLogo);
      if (embutido) payload.vehicle.brandLogo = embutido;
    }

    writeCache(normalizedPlate, payload);

    console.log(
      '[plate-proxy] Consulta concluída com sucesso.'
    );

    return res.json(payload);

  } catch (error) {
    return respondPlateError(res, error, { provider: 'scrape' });
  }
});

const server = app.listen(
  PORT,
  '0.0.0.0',
  () => {
    console.log(
      `[plate-proxy] Running on port ${PORT}`
    );

    const provider = resolvePlateProvider();

    if (provider === 'api') {
      console.log('[plate-proxy] Provider: API de placa (sem navegador, sem proxy)');
    } else {
      console.log(
        `[plate-proxy] Provider: scraping | Navegador: ${
          browserMode() === 'remote'
            ? 'remoto via CDP (PLATE_BROWSER_WS_ENDPOINT)'
            : 'local (Chromium do Playwright)'
        }`
      );
    }
  }
);

async function shutdown(signal) {
  console.log(`[plate-proxy] Recebido ${signal}, encerrando...`);
  server.close();
  await closeBrowser().catch(() => {});
  process.exit(0);
}

['SIGINT', 'SIGTERM'].forEach((signal) => {
  process.on(signal, () => {
    shutdown(signal);
  });
});

module.exports = app;
