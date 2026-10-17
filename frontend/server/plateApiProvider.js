/**
 * Consulta de placa via API dedicada (ex.: apiplacas.com.br / WDAPI).
 *
 * Por que isso existe:
 *   O caminho antigo (`plateFetcher.js`) faz scraping de um site protegido pelo
 *   Cloudflare. Isso obriga a subir um navegador headless (Playwright) E a sair
 *   por um IP residencial (proxy), o que traz duas dependências externas:
 *   um serviço de navegador remoto (Browserless) e um host Node (Render).
 *
 *   Este módulo troca o scraping por uma chamada HTTP simples. Sem Chromium, sem
 *   proxy residencial e sem host que "dorme" — roda até em função serverless.
 *
 * O retorno é convertido para o MESMO formato que o parser do scraping produz,
 * então o frontend (PlateResult/PlateSearch) não precisa de nenhuma mudança:
 *   { vehicle, fipePrimary, sameYearModels, candidatesCount, meta }
 *
 * Configuração (variáveis de ambiente):
 *   PLATE_API_TOKEN      -> token da conta (obrigatório para usar este caminho)
 *   PLATE_API_BASE_URL   -> padrão: https://wdapi2.com.br
 *   PLATE_API_TIMEOUT_MS -> padrão: 15000
 *
 * Este módulo é intencionalmente autocontido (não importa plateScraper.js) para
 * que o caminho "sem scraping" possa sobreviver à remoção do código antigo.
 */

const DEFAULT_BASE_URL = 'https://wdapi2.com.br';
const DEFAULT_TIMEOUT_MS = 15000;
const PLATE_REGEX = /^(?:[A-Z]{3}\d{4}|[A-Z]{3}\d[A-Z]\d{2})$/;

/** Erro com código estável, para o Express traduzir em status HTTP. */
class PlateApiError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'PlateApiError';
    this.code = code;
    this.meta = meta;
  }
}

function normalizePlateInput(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function isValidPlate(value) {
  return PLATE_REGEX.test(value);
}

function apiBaseUrl() {
  return (process.env.PLATE_API_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function apiToken() {
  return String(process.env.PLATE_API_TOKEN || '').trim();
}

/** `true` quando existe token: é o que liga o caminho "sem scraping". */
function isPlateApiConfigured() {
  return Boolean(apiToken());
}

function apiTimeoutMs() {
  const value = Number(process.env.PLATE_API_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TIMEOUT_MS;
}

/** Evita vazar o token em logs/mensagens de erro. */
function maskToken(token) {
  const value = String(token || '');
  if (!value) return '';
  if (value.length <= 6) return '***';
  return `${value.slice(0, 4)}***${value.slice(-2)}`;
}

/** Primeiro valor não vazio, já trimado. */
function pick(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return '';
}

function parseBody(body) {
  if (!body) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/**
 * Faz a requisição e traduz o status HTTP da fonte em erro tipado.
 * Códigos documentados pela API: 200 ok, 400 URL, 401 placa inválida,
 * 402 token inválido, 406 sem resultados, 429 limite atingido.
 */
async function requestJson(url, { timeout } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout || apiTimeoutMs());

  let response;
  let body = '';

  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    body = await response.text();
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new PlateApiError('PLATE_API_TIMEOUT', 'A consulta de placa demorou demais para responder.', {
        timeoutMs: timeout || apiTimeoutMs(),
      });
    }
    throw new PlateApiError('PLATE_API_UNAVAILABLE', 'Não foi possível falar com o serviço de consulta de placa.', {
      cause: error?.message,
    });
  } finally {
    clearTimeout(timer);
  }

  const json = parseBody(body);
  const status = response.status;

  if (status === 200 && json) return json;

  const message = pick(json?.message, json?.mensagemRetorno);

  // A documentação fala em 402 para token inválido, mas a API real responde 403
  // {"message": "Token Invalido"}. Cobrimos os dois casos (e o texto, por
  // segurança) para não confundir erro de credencial com falha temporária.
  const tokenProblem = /token/i.test(message) && /invalid|expirad|incorret/i.test(message);

  if (status === 402 || status === 403 || tokenProblem) {
    throw new PlateApiError('PLATE_API_UNAUTHORIZED', 'O token do serviço de placa está inválido ou expirado.', {
      status,
      hint: 'Confira PLATE_API_TOKEN.',
    });
  }

  if (status === 401) {
    throw new PlateApiError('INVALID_PLATE', message || 'Placa inválida no formato exigido pelo serviço.', {
      status,
    });
  }

  if (status === 406) {
    throw new PlateApiError('PLATE_NOT_FOUND', 'Placa não encontrada na base do serviço.', { status });
  }

  if (status === 429) {
    throw new PlateApiError(
      'PLATE_API_RATE_LIMITED',
      'O limite de consultas do plano foi atingido. Tente novamente mais tarde.',
      { status }
    );
  }

  throw new PlateApiError(
    'PLATE_API_UNAVAILABLE',
    message || 'O serviço de consulta de placa respondeu com um erro inesperado.',
    { status, body: String(body || '').slice(0, 300) }
  );
}

/** Monta o objeto `vehicle` a partir do JSON (mistura de campos raiz + `extra`). */
function buildVehicle(json, extra, queriedPlate) {
  return {
    // Usamos a placa consultada (já normalizada pelo usuário) para o preview
    // visual não "trocar de formato" por causa da resposta da fonte.
    plate: queriedPlate,
    brand: pick(json.marca, json.MARCA),
    brandLogo: pick(json.logo),
    model: pick(json.modelo, json.MODELO),
    version: pick(json.VERSAO, json.SUBMODELO, extra.grupo),
    year: pick(extra.ano_modelo, json.anoModelo, json.ano),
    manufactureYear: pick(extra.ano_fabricacao, json.ano),
    color: pick(json.cor),
    fuel: pick(extra.combustivel),
    // `category` alimenta vehicleTypeFromCategory() no frontend (cars/motorcycles/trucks).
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

/**
 * Candidatos FIPE já vêm com `score` de semelhança calculado pela fonte
 * (o mesmo trabalho que o ranking do scraping fazia). Ordenamos por score.
 */
function buildFipeCandidates(json) {
  const dados = Array.isArray(json?.fipe?.dados) ? json.fipe.dados : [];

  return dados
    .map((item) => ({
      code: pick(item.codigo_fipe),
      model: pick(item.texto_modelo),
      value: pick(item.texto_valor),
      score: Number(item.score) || 0,
      reference: pick(item.mes_referencia),
      fuel: pick(item.combustivel),
      brand: pick(item.texto_marca),
    }))
    .filter((item) => item.code || item.model || item.value)
    .sort((a, b) => b.score - a.score);
}

/** Converte o JSON da fonte para o payload que o app já consome. */
function toPayload(json, queriedPlate, { durationMs = null, cached = false } = {}) {
  const extra = json.extra || {};

  const temVeiculo = Boolean(pick(json.marca, json.MARCA, extra.tipo_veiculo, json.modelo, json.MODELO));
  if (!temVeiculo) {
    throw new PlateApiError('PLATE_NOT_FOUND', 'Placa não encontrada na base do serviço.', {
      mensagemRetorno: pick(json.mensagemRetorno),
    });
  }

  const vehicle = buildVehicle(json, extra, queriedPlate);
  const candidates = buildFipeCandidates(json);
  const [best, ...others] = candidates;
  const maxCandidates = Number(process.env.PLATE_MAX_CANDIDATES || 10);

  return {
    vehicle,
    fipePrimary: best
      ? {
          code: best.code,
          model: best.model,
          value: best.value,
          // O frontend usa matchScore só para decidir o rótulo
          // ("Modelo mais provável" x "sugerido pela fonte").
          matchScore: best.score ? Math.min(1, best.score / 100) : 0,
          matchedTokens: [],
          ambiguity: 'fonte',
        }
      : null,
    sameYearModels: others
      .slice(0, maxCandidates)
      .map(({ code, model, value }) => ({ code, model, value })),
    candidatesCount: candidates.length,
    meta: {
      source: `${apiBaseUrl()}/consulta`,
      queriedAt: new Date().toISOString(),
      warnings: candidates.length ? [] : ['A fonte não retornou valores da Tabela FIPE para esta placa.'],
      provider: 'api',
      durationMs,
      cached,
    },
  };
}

/**
 * Consulta a placa na API dedicada.
 *
 * @returns {Promise<object>} payload no formato interno do app
 * @throws {PlateApiError} com `code` estável
 */
async function fetchPlateFromApi(plate, { token, baseUrl, timeout } = {}) {
  const normalized = normalizePlateInput(plate);

  if (!isValidPlate(normalized)) {
    throw new PlateApiError('INVALID_PLATE', 'Placa inválida. Use um formato válido, como ABC1234 ou ABC1D23.');
  }

  const usarToken = String(token || apiToken() || '').trim();
  if (!usarToken) {
    throw new PlateApiError(
      'PLATE_API_NOT_CONFIGURED',
      'O serviço de consulta de placa não está configurado (PLATE_API_TOKEN ausente).'
    );
  }

  const base = String(baseUrl || apiBaseUrl()).replace(/\/+$/, '');
  const url = `${base}/consulta/${encodeURIComponent(normalized)}/${encodeURIComponent(usarToken)}`;

  const startedAt = Date.now();
  const json = await requestJson(url, { timeout });
  const durationMs = Date.now() - startedAt;

  return toPayload(json, normalized, { durationMs });
}

/** Consulta o saldo/limite do plano. Útil para monitorar o consumo do token. */
async function fetchApiBalance({ token, baseUrl, timeout } = {}) {
  const usarToken = String(token || apiToken() || '').trim();

  if (!usarToken) {
    throw new PlateApiError(
      'PLATE_API_NOT_CONFIGURED',
      'O serviço de consulta de placa não está configurado (PLATE_API_TOKEN ausente).'
    );
  }

  const base = String(baseUrl || apiBaseUrl()).replace(/\/+$/, '');
  const json = await requestJson(`${base}/saldo/${encodeURIComponent(usarToken)}`, { timeout });

  return {
    remaining: Number(json?.qtdConsultas ?? 0),
    raw: json,
  };
}

module.exports = {
  PlateApiError,
  DEFAULT_BASE_URL,
  normalizePlateInput,
  isValidPlate,
  apiBaseUrl,
  apiToken,
  apiTimeoutMs,
  maskToken,
  isPlateApiConfigured,
  buildVehicle,
  buildFipeCandidates,
  toPayload,
  fetchPlateFromApi,
  fetchApiBalance,
};
