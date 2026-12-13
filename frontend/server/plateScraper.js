'use strict';

/**
 * Parser da consulta de placa do tabelafipebrasil.com.
 *
 * A fonte redesenhou a página (2026): os seletores antigos
 * (.fipeTablePriceDetail, .fipe-desktop) sumiram e o parser anterior
 * devolvia not_found para placa real. Esta versão trabalha em camadas,
 * da mais específica para a mais genérica, para sobreviver a mudanças
 * de layout:
 *
 *   1. Seletores antigos, se voltarem a existir.
 *   2. Pares rótulo:valor genéricos (table, dl, li, div/p).
 *   3. Fallback por texto (title e frase "corresponde a um ...").
 *   4. Candidatos FIPE por blocos com código + valor, ou regex global.
 *
 * Regra de ouro: not_found só com texto explícito de "não encontrado"
 * ou quando não há absolutamente nenhum sinal da placa. Se a página
 * menciona a placa consultada mas nada foi parseado, o retorno é
 * selector_changed — quebra de layout nunca é mascarada como placa
 * inexistente.
 */

const cheerio = require('cheerio');

const SOURCE_URL = 'https://www.tabelafipebrasil.com/placa';

// Sem \b no fim: no HTML os blocos colam ("005508-5R$ 110.189,00").
const FIPE_CODE_RE = /(?<![0-9])(\d{6}-\d)(?![0-9])/;
const FIPE_CODE_RE_GLOBAL = /(?<![0-9])(\d{6}-\d)(?![0-9])/g;
const MONEY_RE = /R\$\s*([\d.]+,\d{2})/;
const MONEY_RE_GLOBAL = /R\$\s*([\d.]+,\d{2})/g;

/* ------------------------------------------------------------------ */
/* Placa                                                               */
/* ------------------------------------------------------------------ */

function normalizePlateInput(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

function isValidPlate(value) {
  return /^(?:[A-Z]{3}\d{4}|[A-Z]{3}\d[A-Z]\d{2})$/.test(normalizePlateInput(value));
}

function buildPlateUrl(plate) {
  return `${SOURCE_URL}/${normalizePlateInput(plate)}`;
}

/* ------------------------------------------------------------------ */
/* Texto / normalização                                                */
/* ------------------------------------------------------------------ */

function stripAccents(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function normKey(text) {
  return stripAccents(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function bodyText($) {
  $('script, style, noscript, svg').remove();
  return cleanText($('body').text());
}

/* ------------------------------------------------------------------ */
/* Cloudflare / conteúdo FIPE                                          */
/* ------------------------------------------------------------------ */

function hasFipeContent(html) {
  if (!html || typeof html !== 'string') return false;
  if (/fipeTablePriceDetail|fipe-desktop|fipeLogoIMG/i.test(html)) return true;
  if (FIPE_CODE_RE.test(html) && MONEY_RE.test(html)) return true;
  // "Tabela FIPE" acompanhada de um valor em reais nas proximidades.
  const text = stripAccents(html.replace(/<[^>]*>/g, ' '));
  const idx = text.toLowerCase().indexOf('tabela fipe');
  if (idx !== -1) {
    const window = text.slice(Math.max(0, idx - 200), idx + 800);
    if (MONEY_RE.test(window)) return true;
  }
  return false;
}

function isCloudflareChallenge(html, headers) {
  if (headers) {
    let mitigated = '';
    try {
      mitigated =
        typeof headers.get === 'function'
          ? headers.get('cf-mitigated') || ''
          : headers['cf-mitigated'] || headers['CF-Mitigated'] || '';
    } catch (_) {
      mitigated = '';
    }
    if (/challenge/i.test(String(mitigated))) return true;
  }

  if (!html || typeof html !== 'string') return false;
  const lower = html.toLowerCase();

  if (lower.includes('just a moment')) return true;
  if (lower.includes('enable javascript and cookies')) return true;
  if (lower.includes('cf_chl_opt')) return true;
  if (lower.includes('challenge-form')) return true;
  if (lower.includes('attention required') && lower.includes('cloudflare')) return true;

  // O script da plataforma de desafio também aparece em páginas normais
  // servidas atrás do Cloudflare; só conta como desafio se não houver
  // conteúdo FIPE de verdade na página.
  if (lower.includes('/cdn-cgi/challenge-platform/') && !hasFipeContent(html)) {
    return true;
  }

  return false;
}

/* ------------------------------------------------------------------ */
/* Ranking de candidatos FIPE                                          */
/* ------------------------------------------------------------------ */

// Tokens que diferenciam versões quase idênticas (câmbio/portas). Se os
// candidatos do topo só diferem por eles, o resultado é ambíguo.
const AMBIGUITY_TOKENS = new Set([
  'mec', 'manual', 'aut', 'automatico', 'automatica', 'cvt', 'dsg', 'tiptronic',
  'powershift', 'dualogic', 'imotion', 'easytronic', 'amt', 'at', 'mt',
  '2p', '3p', '4p', '5p', '2portas', '3portas', '4portas', '5portas',
]);

// Abreviações comuns na ficha da placa vs nome completo da versão FIPE.
// Vale para os dois lados: "HL" na placa e "Hig." no candidato viram o
// mesmo token, assim como "CL"/"Comfor." e "Sens"/"Sense".
const TOKEN_ALIASES = {
  hl: 'highline',
  hig: 'highline',
  highline: 'highline',
  cl: 'comfortline',
  comfor: 'comfortline',
  comf: 'comfortline',
  comfortline: 'comfortline',
  sens: 'sense',
  sense: 'sense',
  gl: 'trendline',
  trend: 'trendline',
  trendline: 'trendline',
  aut: 'aut',
  automatico: 'aut',
  automatica: 'aut',
  at: 'aut',
  mec: 'mec',
  manual: 'mec',
  mt: 'mec',
};

/**
 * A fonte cola palavras dos blocos vizinhos: "VolkswagenSaveiro",
 * "CD2022", "FlexFIPE", "2022Flex". Separa antes de normalizar, senão
 * o token vira "volkswagensaveiro" e não casa com nada.
 */
function splitGluedWords(text) {
  return String(text || '')
    .replace(/([a-zà-ÿ])([A-ZÀ-Þ])/g, '$1 $2')
    .replace(/([A-ZÀ-Þ]{2,})([A-ZÀ-Þ][a-zà-ÿ])/g, '$1 $2')
    .replace(/([A-Za-zÀ-ÿ])((?:19|20)\d{2})\b/g, '$1 $2')
    .replace(/((?:19|20)\d{2})([A-Za-zÀ-ÿ])/g, '$1 $2');
}

function tokenize(text) {
  return normKey(splitGluedWords(text))
    .split(' ')
    .filter((t) => t && !/^\d+$/.test(t))
    .map((t) => TOKEN_ALIASES[t] || t);
}

function scoreModelMatch(vehicleModel, candidateModel) {
  const wanted = [...new Set(tokenize(vehicleModel))];
  const offered = new Set(tokenize(candidateModel));
  if (!wanted.length || !offered.size) return { score: 0, matchedTokens: [] };

  // Token de 1 letra ("t" de T-Cross) pesa pouco: ele aparece solto em
  // outros modelos ("Saveiro CROSS 1.6 T.") e não pode, somado a "cross",
  // vencer o candidato que casa t-cross + tsi + versão (hl/hig).
  const hasBiggerToken = wanted.some((t) => t.length > 1);
  const weight = (t) => (t.length === 1 && hasBiggerToken ? 0.2 : 1);

  const matchedTokens = wanted.filter((t) => offered.has(t));
  const totalWeight = wanted.reduce((sum, t) => sum + weight(t), 0);
  const matchedWeight = matchedTokens.reduce((sum, t) => sum + weight(t), 0);
  // Cobertura ponderada dos tokens do veículo, com leve penalidade por
  // tokens extras do candidato (versão mais específica que a do veículo).
  const extra = [...offered].filter((t) => !wanted.includes(t)).length;
  const score = matchedWeight / totalWeight - extra * 0.01;
  return { score: Math.max(0, Math.round(score * 1000) / 1000), matchedTokens };
}

function rankFipeRows(rows, vehicleModel) {
  const ranked = (rows || []).map((row) => {
    const model = cleanModelName(row.model, row.brand);
    const { score, matchedTokens } = scoreModelMatch(vehicleModel, model);
    return { ...row, model, matchScore: score, matchedTokens };
  });

  ranked.sort((a, b) => b.matchScore - a.matchScore);

  if (ranked.length) {
    const top = ranked[0];
    const topCore = tokenize(top.model).filter((t) => !AMBIGUITY_TOKENS.has(t)).join(' ');
    // Conta o próprio primário: ambiguousCount nunca é 0.
    let ambiguous = 1;
    for (let i = 1; i < ranked.length; i += 1) {
      const row = ranked[i];
      if (row.matchScore < top.matchScore) break;
      const core = tokenize(row.model).filter((t) => !AMBIGUITY_TOKENS.has(t)).join(' ');
      if (core === topCore) ambiguous += 1;
    }
    top.ambiguousCount = ambiguous;
  }

  return ranked;
}

/* ------------------------------------------------------------------ */
/* Extração: ficha do veículo                                          */
/* ------------------------------------------------------------------ */

const LABEL_TO_FIELD = {
  marca: 'brand',
  fabricante: 'brand',
  modelo: 'model',
  versao: 'model',
  ano: 'year',
  'ano modelo': 'year',
  'ano do modelo': 'year',
  'ano fabricacao': 'manufactureYear',
  'ano de fabricacao': 'manufactureYear',
  cor: 'color',
  combustivel: 'fuel',
  chassi: 'chassis',
  'final do chassi': 'chassis',
  uf: 'state',
  estado: 'state',
  municipio: 'city',
  cidade: 'city',
  importado: 'imported',
  categoria: 'category',
  'tipo de veiculo': 'category',
  tipo: 'category',
  especie: 'species',
  segmento: 'segment',
  cilindrada: 'engineSize',
  cilindradas: 'engineSize',
  motor: 'engineSize',
  potencia: 'power',
  passageiros: 'passengers',
  'numero de passageiros': 'passengers',
  placa: 'plate',
};

function emptyVehicle(plate) {
  return {
    plate: plate || '',
    brand: '',
    brandLogo: '',
    model: '',
    year: '',
    manufactureYear: '',
    color: '',
    fuel: '',
    category: '',
    species: '',
    segment: '',
    engineSize: '',
    power: '',
    passengers: '',
    imported: '',
    chassis: '',
    city: '',
    state: '',
  };
}

function applyLabel(vehicle, rawLabel, rawValue) {
  const field = LABEL_TO_FIELD[normKey(rawLabel)];
  const value = cleanText(rawValue);
  if (!field || !value || value.length > 120) return false;
  // "Ano" sozinho às vezes é fabricação; "Ano Modelo" sempre vence para year.
  if (field === 'year' && vehicle.year && normKey(rawLabel) === 'ano') {
    if (!vehicle.manufactureYear) vehicle.manufactureYear = value;
    return true;
  }
  if (!vehicle[field]) vehicle[field] = value;
  return true;
}

/** Camada 1: seletores antigos. */
function extractLegacy($, vehicle) {
  let found = false;

  $('.fipeTablePriceDetail tr, .fipe-desktop tr').each((_, tr) => {
    const cells = $(tr).find('td, th');
    if (cells.length >= 2) {
      const label = cleanText($(cells[0]).text());
      const value = cleanText($(cells[1]).text());
      if (applyLabel(vehicle, label, value)) found = true;
    }
  });

  const logo = $('img.fipeLogoIMG').attr('src');
  if (logo) vehicle.brandLogo = logo;

  return found;
}

/** Camada 2: pares rótulo:valor genéricos. */
function extractLabelPairs($, vehicle) {
  let found = false;

  // table tr td/th
  $('table tr').each((_, tr) => {
    const cells = $(tr).children('td, th');
    if (cells.length >= 2) {
      const label = cleanText($(cells[0]).text()).replace(/:$/, '');
      const value = cleanText($(cells[1]).text());
      if (applyLabel(vehicle, label, value)) found = true;
    }
  });

  // dl dt/dd
  $('dl').each((_, dl) => {
    const dts = $(dl).find('dt');
    dts.each((i, dt) => {
      const dd = $(dt).next('dd');
      if (dd.length && applyLabel(vehicle, cleanText($(dt).text()), cleanText(dd.text()))) {
        found = true;
      }
    });
  });

  // li / div / p / span com "Rótulo: valor" (só folhas, texto curto)
  $('li, p, div, span, td').each((_, el) => {
    const $el = $(el);
    if ($el.children().length > 2) return;
    const text = cleanText($el.text());
    if (!text || text.length > 140) return;
    const match = text.match(/^([^:]{2,40}):\s*(.+)$/);
    if (!match) return;
    if (applyLabel(vehicle, match[1], match[2])) found = true;
  });

  // Logo da marca: img com alt/src contendo a marca ou "logo".
  if (!vehicle.brandLogo) {
    $('img').each((_, img) => {
      if (vehicle.brandLogo) return;
      const src = $(img).attr('src') || '';
      const alt = normKey($(img).attr('alt') || '');
      if (/logo|marca/i.test(src) || (vehicle.brand && alt.includes(normKey(vehicle.brand)))) {
        vehicle.brandLogo = src;
      }
    });
  }

  return found;
}

/** Camada 3: fallback por texto (title + frase descritiva). */
function extractFromText($, vehicle, text, warnings) {
  const title = cleanText($('title').text());
  // "Tabela FIPE Brasil - Placa DGN9I06 - Volkswagen T CROSS HL TSI 2022"
  const titleMatch = title.match(/placa\s+[A-Z]{3}-?\d[A-Z0-9]\d{2}\s*[-–—]\s*(.+?)\s+(\d{4})\s*$/i);
  if (titleMatch) {
    const nameParts = cleanText(titleMatch[1]).split(' ');
    if (!vehicle.brand && nameParts.length) vehicle.brand = nameParts[0];
    if (!vehicle.model && nameParts.length > 1) vehicle.model = nameParts.slice(1).join(' ');
    if (!vehicle.year) vehicle.year = titleMatch[2];
  }

  // "A placa DGN9I06 corresponde a um carro Volkswagen T CROSS HL TSI 2022
  //  de cor AZUL final de chassi **47419 e com registro em São Paulo (SP)."
  const sentence = text.match(
    /corresponde a um[a]?\s+(\S+)\s+(.+?)\s+(\d{4})\s+de cor\s+(.+?)\s+final de chassi\s+\*+(\d+)\s+e com registro em\s+(.+?)\s*\(([A-Z]{2})\)/i
  );
  if (sentence) {
    if (!vehicle.category) vehicle.category = cleanText(sentence[1]);
    const nameParts = cleanText(sentence[2]).split(' ');
    if (!vehicle.brand && nameParts.length) vehicle.brand = nameParts[0];
    if (!vehicle.model && nameParts.length > 1) vehicle.model = nameParts.slice(1).join(' ');
    if (!vehicle.year) vehicle.year = sentence[3];
    if (!vehicle.color) vehicle.color = cleanText(sentence[4]);
    if (!vehicle.chassis) vehicle.chassis = `*******${sentence[5]}`;
    if (!vehicle.city) vehicle.city = cleanText(sentence[6]);
    if (!vehicle.state) vehicle.state = sentence[7];
  } else if (!vehicle.brand && !vehicle.model) {
    warnings.push('frase-descritiva-nao-encontrada');
  }
}

/* ------------------------------------------------------------------ */
/* Extração: candidatos FIPE                                           */
/* ------------------------------------------------------------------ */

// Marcas que a fonte cola na frente do modelo ("VolkswagenSaveiro ...").
const KNOWN_BRANDS = [
  'volkswagen', 'chevrolet', 'fiat', 'ford', 'honda', 'toyota', 'hyundai',
  'renault', 'nissan', 'jeep', 'peugeot', 'citroen', 'mitsubishi', 'kia',
  'bmw', 'mercedes-benz', 'mercedes', 'audi', 'volvo', 'land rover',
  'chery', 'caoachery', 'byd', 'gwm', 'ram', 'suzuki', 'subaru', 'mini',
  'yamaha', 'kawasaki', 'harley-davidson', 'scania', 'iveco', 'man',
];

/**
 * Deixa o nome do candidato legível: separa palavras coladas
 * ("VolkswagenSaveiro" -> "Volkswagen Saveiro", "CD2022" -> "CD 2022"),
 * tira o prefixo da marca repetido e o rabo solto da fonte
 * ("... 2022 FlexFIPE" -> sem ano/combustível/FIPE no fim).
 * O combustível no meio do nome ("1.4 Flex 16V") é mantido.
 */
function cleanModelName(rawModel, brand) {
  let model = cleanText(splitGluedWords(rawModel))
    .replace(/c[óo]digo\s*fipe/gi, ' ')
    .replace(/[|•·:]+/g, ' ')
    .replace(/\s+[-–—]\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Prefixo da marca: a informada ou uma conhecida, se sobrar modelo.
  const prefixes = [brand, ...KNOWN_BRANDS].filter(Boolean);
  for (const prefix of prefixes) {
    const words = cleanText(prefix).split(' ').length;
    const head = model.split(' ').slice(0, words).join(' ');
    if (normKey(head) === normKey(prefix) && model.split(' ').length > words) {
      model = model.split(' ').slice(words).join(' ');
      break;
    }
  }

  // Rabo solto, repetido: FIPE, ano e combustível no fim.
  let previous;
  do {
    previous = model;
    model = model
      .replace(/\s*\bfipe\s*$/i, '')
      .replace(/\s*\b(19|20)\d{2}\s*$/i, '')
      .replace(/\s*\b(gasolina|flex|diesel|etanol|álcool|alcool|híbrido|hibrido|elétrico|eletrico|gnv)\s*$/i, '')
      .trim();
  } while (model !== previous && model);

  return model;
}

function cleanCandidateModel(blockText, code, value, brand) {
  let model = cleanText(splitGluedWords(blockText))
    .replace(code, ' ')
    .replace(new RegExp(`R\\$\\s*${value.replace(/[.,]/g, '\\$&')}`), ' ');
  model = cleanModelName(model, brand);
  // Blocos grandes podem trazer texto vizinho; o nome da versão é curto.
  if (model.length > 90) model = model.slice(0, 90).trim();
  return model;
}

function extractFipeCandidates($, text, brand) {
  const byCode = new Map();

  const consider = (blockText) => {
    const codeMatch = blockText.match(FIPE_CODE_RE);
    const moneyMatch = blockText.match(MONEY_RE);
    if (!codeMatch || !moneyMatch) return;
    const code = codeMatch[1];
    if (byCode.has(code)) return;
    const value = `R$ ${moneyMatch[1]}`;
    const model = cleanCandidateModel(blockText, code, moneyMatch[1], brand);
    if (!model) return;
    byCode.set(code, { code, model, value });
  };

  // Blocos prováveis, do menor para o maior (folhas primeiro).
  const blocks = [];
  $('li, tr, article, p, div').each((_, el) => {
    const blockText = cleanText($(el).text());
    if (blockText.length >= 10 && blockText.length <= 300) blocks.push(blockText);
  });
  blocks.sort((a, b) => a.length - b.length);
  blocks.forEach(consider);

  // Regex global: código e valor próximos no texto corrido.
  if (!byCode.size) {
    const codeMatches = [...text.matchAll(FIPE_CODE_RE_GLOBAL)];
    const moneyMatches = [...text.matchAll(MONEY_RE_GLOBAL)];
    for (const codeMatch of codeMatches) {
      const code = codeMatch[1];
      if (byCode.has(code)) continue;
      const near = moneyMatches
        .map((m) => ({ m, dist: Math.abs(m.index - codeMatch.index) }))
        .filter((x) => x.dist <= 220)
        .sort((a, b) => a.dist - b.dist)[0];
      if (!near) continue;
      const start = Math.max(0, Math.min(codeMatch.index, near.m.index) - 120);
      const end = Math.min(text.length, Math.max(codeMatch.index, near.m.index) + 60);
      const slice = text.slice(start, end);
      const value = `R$ ${near.m[1]}`;
      const model = cleanCandidateModel(slice, code, near.m[1], brand);
      if (model) byCode.set(code, { code, model, value });
    }
  }

  return [...byCode.values()];
}

/* ------------------------------------------------------------------ */
/* Parse principal                                                     */
/* ------------------------------------------------------------------ */

const NOT_FOUND_PATTERNS = [
  /placa n[aã]o encontrada/i,
  /n[aã]o encontramos (a placa|dados|resultados)/i,
  /nenhum (ve[ií]culo|resultado) encontrado/i,
  /placa inv[aá]lida ou n[aã]o localizada/i,
];

function parsePlateHtml(html, queriedPlate) {
  const plate = normalizePlateInput(queriedPlate);
  const warnings = [];

  if (!html || typeof html !== 'string') {
    return { type: 'selector_changed', message: 'Resposta vazia da fonte.', warnings: ['html-vazio'] };
  }

  const $ = cheerio.load(html);
  const text = bodyText($);
  const title = cleanText($('title').text());
  const mentionsPlate =
    plate.length === 7 &&
    (normalizePlateInput(title).includes(plate) ||
      normalizePlateInput(text).includes(plate));

  const vehicle = emptyVehicle(plate);
  extractLegacy($, vehicle);
  extractLabelPairs($, vehicle);
  extractFromText($, vehicle, text, warnings);
  if (!vehicle.plate) vehicle.plate = plate;
  if (!vehicle.manufactureYear && vehicle.year) vehicle.manufactureYear = vehicle.year;

  const hasVehicleData = Boolean(vehicle.brand || vehicle.model || vehicle.color || vehicle.chassis);
  const candidates = extractFipeCandidates($, text, vehicle.brand);

  if (!hasVehicleData && !candidates.length) {
    const explicitNotFound = NOT_FOUND_PATTERNS.some((re) => re.test(text) || re.test(title));
    if (explicitNotFound || !mentionsPlate) {
      return {
        type: 'not_found',
        message: 'Placa não encontrada na fonte de dados.',
      };
    }
    return {
      type: 'selector_changed',
      message: 'A página da fonte mudou e não conseguimos interpretar os dados.',
      warnings: [...warnings, 'placa-mencionada-sem-dados-parseados'],
    };
  }

  if (!candidates.length) warnings.push('sem-candidatos-fipe');
  if (!hasVehicleData) warnings.push('sem-dados-do-veiculo');

  const ranked = rankFipeRows(candidates, vehicle.model || `${vehicle.brand} ${vehicle.model}`);
  const fipePrimary = ranked.length ? ranked[0] : null;
  const sameYearModels = ranked;

  return {
    type: 'success',
    data: {
      vehicle,
      fipePrimary,
      sameYearModels,
      candidatesCount: candidates.length,
      meta: {
        source: SOURCE_URL,
        queriedAt: new Date().toISOString(),
        warnings,
      },
    },
  };
}

module.exports = {
  SOURCE_URL,
  normalizePlateInput,
  isValidPlate,
  buildPlateUrl,
  hasFipeContent,
  isCloudflareChallenge,
  scoreModelMatch,
  rankFipeRows,
  cleanModelName,
  parsePlateHtml,
};
