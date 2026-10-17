import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  PlateApiError,
  normalizePlateInput,
  isValidPlate,
  isPlateApiConfigured,
  maskToken,
  buildFipeCandidates,
  toPayload,
  fetchPlateFromApi,
  fetchApiBalance,
} = require('./plateApiProvider.js');

// Amostra fiel ao retorno documentado pela API de placa (apiplacas/WDAPI).
const SAMPLE = {
  MARCA: 'VW',
  MODELO: 'CROSSFOX',
  SUBMODELO: 'CROSSFOX',
  VERSAO: 'CROSSFOX',
  ano: '2007',
  anoModelo: '2007',
  chassi: '*****10137',
  codigoSituacao: '0',
  cor: 'Prata',
  extra: {
    ano_fabricacao: '2007',
    ano_modelo: '2007',
    cilindradas: '1599',
    combustivel: 'Alcool / Gasolina',
    especie: 'Passageiro',
    municipio: 'SAO LEOPOLDO',
    quantidade_passageiro: '5',
    segmento: 'Auto',
    sub_segmento: 'AU - HATCH PEQUENO',
    tipo_veiculo: 'Automovel',
    uf: 'RS',
  },
  fipe: {
    dados: [
      {
        codigo_fipe: '005225-6',
        texto_modelo: 'CROSSFOX 1.6 Mi Total Flex 8V 5p',
        texto_valor: 'R$ 28.799,00',
        score: 101,
        mes_referencia: 'maio de 2022',
        combustivel: 'Gasolina',
        texto_marca: 'VW - VolksWagen',
      },
      {
        codigo_fipe: '005226-4',
        texto_modelo: 'CROSSFOX 1.6 Mi Total Flex 8V 5p Aut.',
        texto_valor: 'R$ 30.100,00',
        score: 87,
        mes_referencia: 'maio de 2022',
        combustivel: 'Gasolina',
        texto_marca: 'VW - VolksWagen',
      },
    ],
  },
  logo: 'https://apiplacas.com.br/logos/logosMarcas/vw.png',
  marca: 'VW',
  marcaModelo: 'VW/CROSSFOX',
  mensagemRetorno: 'Sem erros.',
  modelo: 'CROSSFOX',
  municipio: 'São Leopoldo',
  placa: 'INT8C36',
  situacao: 'Sem restrição',
  uf: 'RS',
};

function mockFetchJson(status, payload) {
  const fn = vi.fn().mockResolvedValue({
    status,
    text: async () => (typeof payload === 'string' ? payload : JSON.stringify(payload)),
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('plateApiProvider', () => {
  beforeEach(() => {
    vi.stubEnv('PLATE_API_TOKEN', 'token-de-teste');
    vi.stubEnv('PLATE_API_BASE_URL', '');
    vi.stubEnv('PLATE_API_TIMEOUT_MS', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normaliza e valida placa', () => {
    expect(normalizePlateInput('abc-1d23')).toBe('ABC1D23');
    expect(isValidPlate('ABC1234')).toBe(true);
    expect(isValidPlate('ABC1D23')).toBe(true);
    expect(isValidPlate('A1C1234')).toBe(false);
    expect(isValidPlate('ABC123')).toBe(false);
  });

  it('considera configurado apenas quando existe token', () => {
    expect(isPlateApiConfigured()).toBe(true);
    vi.stubEnv('PLATE_API_TOKEN', '   ');
    expect(isPlateApiConfigured()).toBe(false);
  });

  it('mascara o token para não vazar em log', () => {
    expect(maskToken('abcdef123456')).toBe('abcd***56');
    expect(maskToken('abc')).toBe('***');
    expect(maskToken('')).toBe('');
  });

  it('ordena os candidatos FIPE pelo score da fonte', () => {
    const candidatos = buildFipeCandidates(SAMPLE);
    expect(candidatos).toHaveLength(2);
    expect(candidatos[0].code).toBe('005225-6');
    expect(candidatos[0].score).toBe(101);
    expect(candidatos[1].code).toBe('005226-4');
  });

  it('converte o JSON da fonte no payload que o app já consome', () => {
    const payload = toPayload(SAMPLE, 'INT8C36');

    // vehicle
    expect(payload.vehicle.plate).toBe('INT8C36');
    expect(payload.vehicle.brand).toBe('VW');
    expect(payload.vehicle.model).toBe('CROSSFOX');
    expect(payload.vehicle.year).toBe('2007');
    expect(payload.vehicle.color).toBe('Prata');
    expect(payload.vehicle.chassis).toBe('*****10137');
    expect(payload.vehicle.city).toBe('SAO LEOPOLDO');
    expect(payload.vehicle.state).toBe('RS');
    expect(payload.vehicle.category).toBe('Automovel');
    expect(payload.vehicle.engineSize).toBe('1599');
    expect(payload.vehicle.passengers).toBe('5');
    expect(payload.vehicle.brandLogo).toBe('https://apiplacas.com.br/logos/logosMarcas/vw.png');

    // FIPE
    expect(payload.fipePrimary.code).toBe('005225-6');
    expect(payload.fipePrimary.value).toBe('R$ 28.799,00');
    expect(payload.fipePrimary.matchScore).toBeGreaterThan(0);
    expect(payload.sameYearModels).toHaveLength(1);
    expect(payload.sameYearModels[0].code).toBe('005226-4');
    expect(payload.candidatesCount).toBe(2);

    // meta
    expect(payload.meta.provider).toBe('api');
    expect(payload.meta.source).toContain('wdapi2.com.br');
  });

  it('marca como not_found quando a fonte não devolve veículo', () => {
    expect(() => toPayload({ mensagemRetorno: 'Sem erros.' }, 'ABC1234')).toThrowError(
      PlateApiError
    );

    try {
      toPayload({}, 'ABC1234');
    } catch (error) {
      expect(error.code).toBe('PLATE_NOT_FOUND');
    }
  });

  it('não permite valor de FIPE negativo ou ausente quebrar o payload', () => {
    const payload = toPayload({ MARCA: 'Fiat', MODELO: 'Uno', fipe: { dados: [] } }, 'ABC1234');
    expect(payload.fipePrimary).toBeNull();
    expect(payload.sameYearModels).toEqual([]);
    expect(payload.meta.warnings.length).toBe(1);
  });

  it('monta a URL com a placa normalizada e o token', async () => {
    const fetchMock = mockFetchJson(200, SAMPLE);
    await fetchPlateFromApi('abc-1d23');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe('https://wdapi2.com.br/consulta/ABC1D23/token-de-teste');
  });

  it('rejeita placa inválida sem chamar a rede', async () => {
    const fetchMock = mockFetchJson(200, SAMPLE);

    await expect(fetchPlateFromApi('ABC123')).rejects.toMatchObject({ code: 'INVALID_PLATE' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejeita quando não há token configurado', async () => {
    vi.stubEnv('PLATE_API_TOKEN', '');
    const fetchMock = mockFetchJson(200, SAMPLE);

    await expect(fetchPlateFromApi('ABC1234')).rejects.toMatchObject({
      code: 'PLATE_API_NOT_CONFIGURED',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'INVALID_PLATE', 'Placa Invalida favor usar o formato AAA0X00 ou AAA9999'],
    [402, 'PLATE_API_UNAUTHORIZED', 'Token inválido!'],
    // A API real responde 403 com esta mensagem (a doc diz 402).
    [403, 'PLATE_API_UNAUTHORIZED', 'Token Invalido'],
    [406, 'PLATE_NOT_FOUND', 'Sem resultados!'],
    [429, 'PLATE_API_RATE_LIMITED', 'Limite de consultas atingido!'],
    [500, 'PLATE_API_UNAVAILABLE', 'Erro inesperado'],
  ])('traduz o status HTTP %i no código %s', async (status, code, message) => {
    mockFetchJson(status, { message });

    await expect(fetchPlateFromApi('ABC1234')).rejects.toMatchObject({ code });
  });

  it('trata mensagem de token inválido como erro de credencial mesmo com status inesperado', async () => {
    mockFetchJson(400, { message: 'Token inválido ou expirado' });

    await expect(fetchPlateFromApi('ABC1234')).rejects.toMatchObject({
      code: 'PLATE_API_UNAUTHORIZED',
    });
  });

  it('trata falha de rede como indisponibilidade', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNREFUSED')));

    await expect(fetchPlateFromApi('ABC1234')).rejects.toMatchObject({
      code: 'PLATE_API_UNAVAILABLE',
    });
  });

  it('trata aborto como timeout', async () => {
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(abort));

    await expect(fetchPlateFromApi('ABC1234')).rejects.toMatchObject({
      code: 'PLATE_API_TIMEOUT',
    });
  });

  it('consulta o saldo do plano', async () => {
    const fetchMock = mockFetchJson(200, { qtdConsultas: 3500 });
    const saldo = await fetchApiBalance();

    expect(saldo.remaining).toBe(3500);
    expect(fetchMock.mock.calls[0][0]).toBe('https://wdapi2.com.br/saldo/token-de-teste');
  });

  it('respeita PLATE_API_BASE_URL customizada', async () => {
    vi.stubEnv('PLATE_API_BASE_URL', 'https://meu-proxy.example.com/');
    const fetchMock = mockFetchJson(200, SAMPLE);

    await fetchPlateFromApi('ABC1234');

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://meu-proxy.example.com/consulta/ABC1234/token-de-teste'
    );
  });
});
