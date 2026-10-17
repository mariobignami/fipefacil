/**
 * Servidor FALSO da API de placa — somente para desenvolvimento local.
 *
 * Existe para você conseguir ver/desenvolver a consulta por placa SEM ter um
 * token pago. Ele imita as rotas e os códigos de retorno da API real:
 *
 *   GET /consulta/:placa/:token  -> JSON do veículo + valores FIPE
 *   GET /saldo/:token            -> { qtdConsultas: n }
 *
 * Como usar (em outro terminal):
 *   npm run mock:api
 *
 * E aponte o backend para ele:
 *   $env:PLATE_PROVIDER='api'
 *   $env:PLATE_API_TOKEN='mock'
 *   $env:PLATE_API_BASE_URL='http://localhost:3999'
 *   npm run server
 *
 * Placas terminando em "9999" simulam "não encontrada" (HTTP 406).
 */

const http = require('http');

const PORT = Number(process.env.MOCK_PORT || 3999);

/** Monta a resposta no mesmo formato da API real. */
function buildSample(placa) {
  return {
    MARCA: 'VW',
    MODELO: 'CROSSFOX',
    SUBMODELO: 'CROSSFOX',
    VERSAO: 'CROSSFOX',
    ano: '2007',
    anoModelo: '2007',
    chassi: '*****10137',
    codigoSituacao: '0',
    cor: 'Prata',
    data: '20/07/2022 15:10:09',
    extra: {
      ano_fabricacao: '2007',
      ano_modelo: '2007',
      cilindradas: '1599',
      combustivel: 'Alcool / Gasolina',
      especie: 'Passageiro',
      grupo: 'CROSS FOX',
      modelo: 'VW/CROSSFOX',
      municipio: 'SAO LEOPOLDO',
      nacionalidade: 'Nacional',
      placa: placa,
      placa_modelo_antigo: 'INT8236',
      placa_modelo_novo: 'INT8C36',
      quantidade_passageiro: '5',
      segmento: 'Auto',
      sub_segmento: 'AU - HATCH PEQUENO',
      tipo_veiculo: 'Automovel',
      uf: 'RS',
      uf_placa: 'RS',
    },
    fipe: {
      dados: [
        {
          ano_modelo: '2007',
          codigo_fipe: '005225-6',
          codigo_marca: 59,
          codigo_modelo: '2368',
          combustivel: 'Gasolina',
          id_valor: 77250,
          mes_referencia: 'maio de 2022',
          referencia_fipe: 285,
          score: 101,
          sigla_combustivel: 'G',
          texto_marca: 'VW - VolksWagen',
          texto_modelo: 'CROSSFOX 1.6 Mi Total Flex 8V 5p',
          texto_valor: 'R$ 28.799,00',
          tipo_modelo: 1,
        },
        {
          ano_modelo: '2007',
          codigo_fipe: '005226-4',
          codigo_marca: 59,
          codigo_modelo: '2369',
          combustivel: 'Gasolina',
          id_valor: 77310,
          mes_referencia: 'maio de 2022',
          referencia_fipe: 285,
          score: 87,
          sigla_combustivel: 'G',
          texto_marca: 'VW - VolksWagen',
          texto_modelo: 'CROSSFOX 1.6 Mi Total Flex 8V 5p Aut.',
          texto_valor: 'R$ 30.100,00',
          tipo_modelo: 1,
        },
        {
          ano_modelo: '2007',
          codigo_fipe: '005227-2',
          codigo_marca: 59,
          codigo_modelo: '2370',
          combustivel: 'Alcool / Gasolina',
          id_valor: 77320,
          mes_referencia: 'maio de 2022',
          referencia_fipe: 285,
          score: 64,
          sigla_combustivel: 'A/G',
          texto_marca: 'VW - VolksWagen',
          texto_modelo: 'CROSSFOX 1.6 Mi Total Flex 8V 5p 4p',
          texto_valor: 'R$ 29.450,00',
          tipo_modelo: 1,
        },
      ],
    },
    listamodelo: ['CROSSFOX'],
    logo: 'https://apiplacas.com.br/logos/logosMarcas/vw.png',
    marca: 'VW',
    marcaModelo: 'VW/CROSSFOX',
    mensagemRetorno: 'Sem erros.',
    modelo: 'CROSSFOX',
    municipio: 'São Leopoldo',
    origem: 'NACIONAL',
    placa: placa,
    placa_alternativa: 'INT8236',
    situacao: 'Sem restrição',
    token: '',
    uf: 'RS',
  };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const segments = url.pathname.split('/').filter(Boolean);

  console.log(`[mock-plate-api] ${req.method} ${url.pathname}`);

  // GET /saldo/:token
  if (segments[0] === 'saldo') {
    return sendJson(res, 200, { qtdConsultas: 3500 });
  }

  // GET /consulta/:placa/:token
  if (segments[0] === 'consulta') {
    const placa = String(segments[1] || '').toUpperCase();
    const token = segments[2];

    if (!token) {
      return sendJson(res, 402, { message: 'Token inválido!' });
    }

    if (!/^(?:[A-Z]{3}\d{4}|[A-Z]{3}\d[A-Z]\d{2})$/.test(placa)) {
      return sendJson(res, 401, {
        message: 'Placa Invalida favor usar o formato AAA0X00 ou AAA9999',
      });
    }

    // Convenção do mock: placa terminando em 9999 = não encontrada.
    if (placa.endsWith('9999')) {
      return sendJson(res, 406, { message: 'Sem resultados!' });
    }

    return sendJson(res, 200, buildSample(placa));
  }

  return sendJson(res, 400, { message: 'URL incorreta!' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[mock-plate-api] Rodando em http://localhost:${PORT}`);
  console.log('[mock-plate-api] Use PLATE_API_BASE_URL=http://localhost:' + PORT);
  console.log('[mock-plate-api] Placas terminando em 9999 simulam "não encontrada".');
});
