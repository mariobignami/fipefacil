/**
 * FipeFácil — backend da consulta por placa como Cloudflare Worker.
 *
 * Substitui o serviço Node/Express hospedado no Render. Como o caminho por API
 * não abre navegador nenhum, o Worker é suficiente: não hiberna, não tem
 * cold start de 30–60s e cabe no plano gratuito (100k requisições/dia).
 *
 * Rotas:
 *   GET /                 -> diagnóstico
 *   GET /api/placa?placa= -> dados do veículo + valores FIPE
 *   GET /api/warmup       -> no-op (mantido para o frontend não mudar)
 *   GET /api/quota        -> quantas consultas restam no plano
 *
 * Secrets/vars (ver wrangler.toml):
 *   PLATE_API_TOKEN      (secret)  token da API de placa — obrigatório
 *   ALLOWED_ORIGINS      (var)     origens liberadas no CORS
 *   PLATE_API_BASE_URL   (var)     padrão: https://wdapi2.com.br
 *
 * ⚠️ A conversão do JSON da fonte para o payload do app é a MESMA lógica de
 * `frontend/server/plateApiProvider.js`. Duplicamos de propósito para o Worker
 * ficar autocontido (módulos CJS do Node não rodam no runtime de Workers).
 * Se mudar o formato de um lado, mude do outro.
 */

const DEFAULT_BASE_URL = 'https://wdapi2.com.br';
const UPSTREAM_TIMEOUT_MS = 15000;
const CACHE_TTL_SECONDS = 21600; // 6h — valores FIPE mudam mensalmente
const MAX_CANDIDATES = 10;
const PLATE_REGEX = /^(?:[A-Z]{3}\d{4}|[A-Z]{3}\d[A-Z]\d{2})$/;

function normalizePlateInput(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function isValidPlate(value) {
  return PLATE_REGEX.test(value);
}

function pick(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
}

function resolveCorsOrigin(request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || 'https://mariobignami.github.io')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const origin = request.headers.get('Origin');
  if (!origin) return allowed[0] || '*';
  return allowed.includes(origin) ? origin : allowed[0] || '';
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}

function jsonResponse(body, status, origin, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': status === 200 ? 'no-store' : 'no-store',
      ...corsHeaders(origin),
      ...extraHeaders,
    },
  });
}

function errorResponse(code, message, status, origin, diagnostic) {
  return jsonResponse(
    { error: { code, message }, ...(diagnostic ? { diagnostic } : {}) },
    status,
    origin
  );
}

/** Monta o objeto `vehicle` a partir do JSON da fonte. */
function buildVehicle(json, extra, queriedPlate) {
  return {
    plate: queriedPlate,
    brand: pick(json.marca, json.MARCA),
    brandLogo: pick(json.logo),
    model: pick(json.modelo, json.MODELO),
    version: pick(json.VERSAO, json.SUBMODELO, extra.grupo),
    year: pick(extra.ano_modelo, json.anoModelo, json.ano),
    manufactureYear: pick(extra.ano_fabricacao, json.ano),
    color: pick(json.cor),
    fuel: pick(extra.combustivel),
    category: pick(extra.tipo_veiculo, extra.segmento),
    species: pick(extra.especie, extra['s.especie']),
    segment: pick(extra.sub_segmento, extra.segmento),
    engineSize: pick(extra.cilindradas),
    power: pick(extra.potencia, json.potencia),
    passengers: pick(extra.quantidade_passageiro),
    imported: pick(extra.nacionalidade),
    chassis: pick(json.chassi),
    city: pick(extra.municipio, json.municipio),
    state: pick(extra.uf, json.uf),
    situation: pick(json.situacao),
  };
}

function buildFipeCandidates(json) {
  const dados = Array.isArray(json?.fipe?.dados) ? json.fipe.dados : [];

  return dados
    .map((item) => ({
      code: pick(item.codigo_fipe),
      model: pick(item.texto_modelo),
      value: pick(item.texto_valor),
      score: Number(item.score) || 0,
    }))
    .filter((item) => item.code || item.model || item.value)
    .sort((a, b) => b.score - a.score);
}

function toPayload(json, queriedPlate, { durationMs = null } = {}) {
  const extra = json.extra || {};

  const temVeiculo = Boolean(
    pick(json.marca, json.MARCA, extra.tipo_veiculo, json.modelo, json.MODELO)
  );

  if (!temVeiculo) {
    return null; // placa não encontrada
  }

  const vehicle = buildVehicle(json, extra, queriedPlate);
  const candidates = buildFipeCandidates(json);
  const [best, ...others] = candidates;

  return {
    vehicle,
    fipePrimary: best
      ? {
          code: best.code,
          model: best.model,
          value: best.value,
          matchScore: best.score ? Math.min(1, best.score / 100) : 0,
          matchedTokens: [],
          ambiguity: 'fonte',
        }
      : null,
    sameYearModels: others
      .slice(0, MAX_CANDIDATES)
      .map(({ code, model, value }) => ({ code, model, value })),
    candidatesCount: candidates.length,
    meta: {
      source: `${DEFAULT_BASE_URL}/consulta`,
      queriedAt: new Date().toISOString(),
      warnings: candidates.length
        ? []
        : ['A fonte não retornou valores da Tabela FIPE para esta placa.'],
      provider: 'api',
      durationMs,
      cached: false,
    },
  };
}

async function fetchUpstream(plate, env) {
  const token = String(env.PLATE_API_TOKEN || '').trim();
  if (!token) {
    return { error: 'PLATE_API_NOT_CONFIGURED' };
  }

  const base = String(env.PLATE_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const url = `${base}/consulta/${encodeURIComponent(plate)}/${encodeURIComponent(token)}`;

  let response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return { error: timeout ? 'PLATE_API_TIMEOUT' : 'PLATE_API_UNAVAILABLE' };
  }

  const body = await response.text();
  let json = null;
  try {
    json = JSON.parse(body);
  } catch {
    json = null;
  }

  if (response.status === 200 && json) return { json };

  // A API real responde 403 {"message":"Token Invalido"} (a doc fala 402).
  const message = pick(json?.message, json?.mensagemRetorno);
  const tokenProblem = /token/i.test(message) && /invalid|expirad|incorret/i.test(message);
  if (tokenProblem) return { error: 'PLATE_API_UNAUTHORIZED', status: response.status };

  const map = {
    401: 'INVALID_PLATE',
    402: 'PLATE_API_UNAUTHORIZED',
    403: 'PLATE_API_UNAUTHORIZED',
    406: 'PLATE_NOT_FOUND',
    429: 'PLATE_API_RATE_LIMITED',
  };

  return { error: map[response.status] || 'PLATE_API_UNAVAILABLE', status: response.status };
}

const ERROR_MAP = {
  INVALID_PLATE: [400, 'Placa inválida. Use um formato válido, como ABC1234 ou ABC1D23.'],
  PLATE_NOT_FOUND: [404, 'Placa não encontrada na fonte de dados.'],
  PLATE_API_NOT_CONFIGURED: [
    503,
    'O serviço de consulta de placa não está configurado (PLATE_API_TOKEN ausente).',
  ],
  PLATE_API_UNAUTHORIZED: [
    500,
    'O serviço de consulta de placa está com credenciais inválidas. Avise o suporte.',
  ],
  PLATE_API_RATE_LIMITED: [
    429,
    'O limite de consultas foi atingido. Tente novamente mais tarde.',
  ],
  PLATE_API_TIMEOUT: [504, 'A consulta demorou mais do que o esperado. Tente novamente.'],
  PLATE_API_UNAVAILABLE: [
    503,
    'Falha ao consultar o serviço de placa. Verifique a conexão e tente novamente.',
  ],
};

function fromErrorCode(code, origin, diagnostic) {
  const [status, message] = ERROR_MAP[code] || ERROR_MAP.PLATE_API_UNAVAILABLE;
  return errorResponse(code, message, status, origin, diagnostic);
}

async function handlePlate(request, env, ctx, origin, url) {
  const normalized = normalizePlateInput(url.searchParams.get('placa'));

  if (!isValidPlate(normalized)) {
    return errorResponse(
      'INVALID_PLATE',
      'Placa inválida. Use um formato válido, como ABC1234 ou ABC1D23.',
      400,
      origin
    );
  }

  // Cache de borda do Cloudflare: repetir a mesma placa não gasta consulta
  // do plano nem toca o upstream.
  const cacheKey = new Request(
    `https://fipefacil.cache/api/placa?placa=${normalized}`,
    { method: 'GET' }
  );

  const cached = await caches.default.match(cacheKey);
  if (cached) {
    const payload = await cached.json();
    return jsonResponse(
      { ...payload, meta: { ...payload.meta, cached: true } },
      200,
      origin
    );
  }

  const startedAt = Date.now();
  const upstream = await fetchUpstream(normalized, env);

  if (upstream.error) {
    return fromErrorCode(upstream.error, origin, { status: upstream.status });
  }

  const payload = toPayload(upstream.json, normalized, {
    durationMs: Date.now() - startedAt,
  });

  if (!payload) {
    return fromErrorCode('PLATE_NOT_FOUND', origin);
  }

  ctx.waitUntil(
    caches.default.put(
      cacheKey,
      new Response(JSON.stringify(payload), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `max-age=${CACHE_TTL_SECONDS}`,
        },
      })
    )
  );

  return jsonResponse(payload, 200, origin);
}

async function handleQuota(env, origin) {
  const token = String(env.PLATE_API_TOKEN || '').trim();
  if (!token) {
    return fromErrorCode('PLATE_API_NOT_CONFIGURED', origin);
  }

  const base = String(env.PLATE_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');

  try {
    const response = await fetch(`${base}/saldo/${encodeURIComponent(token)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const json = await response.json().catch(() => null);

    if (!response.ok || !json) {
      return fromErrorCode('PLATE_API_UNAVAILABLE', origin, { status: response.status });
    }

    return jsonResponse({ status: 'ok', remaining: Number(json.qtdConsultas ?? 0) }, 200, origin);
  } catch {
    return fromErrorCode('PLATE_API_UNAVAILABLE', origin);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = resolveCorsOrigin(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method !== 'GET') {
      return errorResponse('METHOD_NOT_ALLOWED', 'Use GET.', 405, origin);
    }

    if (url.pathname === '/' || url.pathname === '') {
      return jsonResponse(
        {
          status: 'ok',
          service: 'fipefacil-api',
          runtime: 'cloudflare-worker',
          plateProvider: 'api',
          plateApiConfigured: Boolean(String(env.PLATE_API_TOKEN || '').trim()),
          cacheTtlSeconds: CACHE_TTL_SECONDS,
        },
        200,
        origin
      );
    }

    if (url.pathname === '/api/warmup') {
      return jsonResponse(
        { status: 'ok', provider: 'api', warmed: false, reason: 'not_needed' },
        200,
        origin
      );
    }

    if (url.pathname === '/api/placa') {
      return handlePlate(request, env, ctx, origin, url);
    }

    if (url.pathname === '/api/quota') {
      return handleQuota(env, origin);
    }

    return errorResponse('NOT_FOUND', 'Rota não encontrada.', 404, origin);
  },
};
