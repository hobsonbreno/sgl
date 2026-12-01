jest.mock('puppeteer-core', () => ({}));
import { BotService } from './bot.service';

describe('BotService', () => {
  let service: BotService;

  beforeEach(() => {
    service = new BotService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });

  it('should calculate search window correctly (dataFinal > hoje)', () => {
    // default ENV values should be used
    const { dataInicialDate, dataFinalDate } = service.calcularJanelaDeBusca();
    const hoje = new Date();

    expect(dataFinalDate.getTime()).toBeGreaterThan(hoje.getTime());
    expect(dataInicialDate.getTime()).toBeLessThan(hoje.getTime());

    // Default config is +45 and -20
    const diffFinal =
      (dataFinalDate.getTime() - hoje.getTime()) / (1000 * 3600 * 24);
    expect(Math.round(diffFinal)).toBe(45);
  });

  it('should match opportunity via deep search items and create record', async () => {
    const perfil = {
      _id: 'perfil-1',
      nome: 'Compra de Materiais',
      modalidades: [6],
      ufs: ['CE'],
      palavrasChave: ['arroz'],
    };

    const botExecucaoModel = {
      create: jest.fn().mockImplementation((doc) => Promise.resolve(doc)),
    };
    const perfilBuscaModel = { find: jest.fn().mockResolvedValue([perfil]) };
    const oportunidadeModel = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest
        .fn()
        .mockImplementation((doc) =>
          Promise.resolve({ ...doc, _id: 'op-123' }),
        ),
    };
    const orgaoModel = {
      findOne: jest.fn().mockResolvedValue({ cnpj: '07954480000179' }),
    };
    const pncpClientService = {
      buscarContratacoesComPropostaAberta: jest.fn().mockResolvedValue({
        resultados: [
          {
            numeroControlePNCP: '07954480000179-1-026410/2025',
            modalidadeId: 6,
            modalidadeNome: 'Pregão - Eletrônico',
            orgaoEntidade: { cnpj: '07954480000179', razaoSocial: 'SEPLAG CE' },
            unidadeOrgao: { ufSigla: 'CE', municipioNome: 'Fortaleza' },
            objetoCompra: 'Registro de preço para aquisição futura',
            usuarioNome: 'Compras.gov.br',
          },
        ],
        parcial: false,
        paginasComFalha: 0,
      }),
      buscarItensDaContratacao: jest
        .fn()
        .mockResolvedValue([{ numeroItem: 1, descricao: 'Leite de arroz' }]),
    };
    const oportunidadeGateway = {
      emitOportunidadeUpdate: jest.fn(),
      emitBotExecutionUpdated: jest.fn(),
    };
    const oportunidadeService = {
      sincronizarItens: jest.fn().mockResolvedValue({}),
    };

    const bot = new BotService(
      botExecucaoModel as any,
      perfilBuscaModel as any,
      oportunidadeModel as any,
      orgaoModel as any,
      {} as any,
      pncpClientService as any,
      {} as any,
      { setUltimaExecucao: jest.fn() } as any,
      { emitDashboardUpdate: jest.fn() } as any,
      { registrarFalha: jest.fn() } as any,
      { logWarn: jest.fn(), logError: jest.fn() } as any,
      oportunidadeGateway as any,
      oportunidadeService as any,
    );

    const resultados = await (bot as any).executarBuscaInterna(false);

    expect(pncpClientService.buscarItensDaContratacao).toHaveBeenCalledTimes(1);
    expect(oportunidadeModel.create).toHaveBeenCalledTimes(1);
    expect(resultados[0].totalNovos).toBe(1);
    expect(resultados[0].erros).toEqual([]);
  });

  it('should abort cooperatively during deep search and record perfilNome', async () => {
    const controller = new AbortController();
    const perfil = {
      _id: 'perfil-1',
      nome: 'Compra de Materiais',
      modalidades: [6, 8],
      ufs: ['CE'],
      palavrasChave: ['arroz'],
    };

    const botExecucaoModel = {
      create: jest.fn().mockImplementation((doc) => Promise.resolve(doc)),
    };
    const perfilBuscaModel = { find: jest.fn().mockResolvedValue([perfil]) };
    const pncpClientService = {
      buscarContratacoesComPropostaAberta: jest.fn().mockResolvedValue({
        resultados: [
          {
            numeroControlePNCP: '07954480000179-1-000001/2026',
            modalidadeId: 6,
            unidadeOrgao: { ufSigla: 'CE' },
            objetoCompra: 'Aquisição genérica 1',
            usuarioNome: 'Compras.gov.br',
          },
          {
            numeroControlePNCP: '07954480000179-1-000002/2026',
            modalidadeId: 6,
            unidadeOrgao: { ufSigla: 'CE' },
            objetoCompra: 'Aquisição genérica 2',
            usuarioNome: 'Compras.gov.br',
          },
          {
            numeroControlePNCP: '07954480000179-1-000003/2026',
            modalidadeId: 6,
            unidadeOrgao: { ufSigla: 'CE' },
            objetoCompra: 'Aquisição genérica 3',
            usuarioNome: 'Compras.gov.br',
          },
        ],
        parcial: false,
        paginasComFalha: 0,
      }),
      buscarItensDaContratacao: jest.fn().mockImplementation(() => {
        controller.abort();
        const err = new Error('Ciclo abortado por timeout.');
        err.name = 'CicloAbortadoError';
        return Promise.reject(err);
      }),
    };

    const bot = new BotService(
      botExecucaoModel as any,
      perfilBuscaModel as any,
      { findOne: jest.fn() } as any,
      { findOne: jest.fn() } as any,
      {} as any,
      pncpClientService as any,
      {} as any,
      { setUltimaExecucao: jest.fn() } as any,
      { emitDashboardUpdate: jest.fn() } as any,
      { registrarFalha: jest.fn() } as any,
      { logWarn: jest.fn(), logError: jest.fn() } as any,
      { emitOportunidadeUpdate: jest.fn() } as any,
      { sincronizarItens: jest.fn() } as any,
    );

    const resultados = await (bot as any).executarBuscaInterna(
      false,
      controller.signal,
    );

    // Não deve buscar a segunda modalidade (8) após aborto
    expect(
      pncpClientService.buscarContratacoesComPropostaAberta,
    ).toHaveBeenCalledTimes(1);
    expect(resultados[0].erros).toHaveLength(1);
    expect(resultados[0].erros[0].perfilNome).toBe('Compra de Materiais');
    expect(resultados[0].erros[0].modalidade).toBe(6);
  });
});
