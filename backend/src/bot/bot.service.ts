import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  forwardRef,
  Inject,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { randomUUID } from 'crypto';
import {
  BotExecucao,
  BotExecucaoDocument,
  BotErroExecucao,
} from './bot-execucao.schema';
import {
  PerfilBusca,
  PerfilBuscaDocument,
} from '../perfil-busca/perfil-busca.schema';
import {
  Oportunidade,
  OportunidadeDocument,
} from '../oportunidade/oportunidade.schema';
import { Orgao, OrgaoDocument } from '../orgao/orgao.schema';
import { Produto, ProdutoDocument } from '../produto/produto.schema';
import { PncpClientService } from '../pncp/services/pncp-client/pncp-client.service';
import {
  mapPncpParaOportunidade,
  PncpContratacaoRawDto,
} from '../pncp/dtos/pncp.dto';
import { ConfiguracaoService } from '../configuracao/configuracao.service';
import { EventsService } from '../events/events.service';
import { SyncFailureLoggerService } from '../observability/sync-failure-logger.service';
import { SystemLogService } from '../observability/system-log/system-log.service';
import { OportunidadeGateway } from '../oportunidade/oportunidade.gateway';
import { OportunidadeService } from '../oportunidade/oportunidade.service';

/** Fontes/portais consideradas públicas e sem custo de acesso para o usuário */
const FONTES_PERMITIDAS = [
  'Secretaria do Planejamento e Gestão do Ceará',
  'Compras.gov.br',
  'MUNICIPIO DE FORTALEZA',
  'BLL Compras',
  'BLL',
  'Licitanet',
  'Comprasbr',
  'Licitar Digital',
  'Portal de Compras Públicas',
  'Banrisul',
  'TCE',
  'PREFEITURA',
  'MUNICIPIO',
  'SECRETARIA',
  'ESTADO',
  'GOVERNO',
  'CAMARA',
  'COMPRAS',
  'SERPRO',
  'PNCP',
  'SISTEMA',
  'PORTAL',
  'LICITACAO',
  'LICITACOES',
  'TRIBUNA',
  'FUNDO',
  'AUTARQUIA',
  'CONSORCIO',
  'HOSPITAL',
  'INSTITUTO',
  'UNIVERSIDADE',
  'EMPRESA',
  'CEARA',
  'GOV',
];

@Injectable()
export class BotService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BotService.name);
  private emExecucao = false;
  private zeroYieldCycles = 0;

  constructor(
    @InjectModel(BotExecucao.name)
    private botExecucaoModel: Model<BotExecucaoDocument>,
    @InjectModel(PerfilBusca.name)
    private perfilBuscaModel: Model<PerfilBuscaDocument>,
    @InjectModel(Oportunidade.name)
    private oportunidadeModel: Model<OportunidadeDocument>,
    @InjectModel(Orgao.name) private orgaoModel: Model<OrgaoDocument>,
    @InjectModel(Produto.name) private produtoModel: Model<ProdutoDocument>,
    private readonly pncpClientService: PncpClientService,
    private schedulerRegistry: SchedulerRegistry,
    @Inject(forwardRef(() => ConfiguracaoService))
    private configService: ConfiguracaoService,
    private eventsService: EventsService,
    private readonly syncFailureLogger: SyncFailureLoggerService,
    private readonly systemLogService: SystemLogService,
    private readonly oportunidadeGateway: OportunidadeGateway,
    @Inject(forwardRef(() => OportunidadeService))
    private oportunidadeService: OportunidadeService,
  ) {}

  async onApplicationBootstrap() {
    const config = await this.configService.getConfiguracao();
    const horarios =
      config?.horariosBuscaBot && config.horariosBuscaBot.length > 0
        ? config.horariosBuscaBot
        : ['08:00', '12:00', '18:00'];

    this.registrarCronDinamicoMultiplos(horarios);

    // Lógica de recuperação ao iniciar o sistema
    setTimeout(() => {
      void (async () => {
        try {
          const hojeDate = new Date();
          const dataHoje = `${hojeDate.getFullYear()}-${String(hojeDate.getMonth() + 1).padStart(2, '0')}-${String(hojeDate.getDate()).padStart(2, '0')}`;

          const currentConfig = await this.configService.getConfiguracao();
          if (
            currentConfig &&
            currentConfig.ultimaExecucaoAutomaticaData !== dataHoje
          ) {
            this.logger.log(
              `[BOT:BOOT] Bot não rodou hoje (${dataHoje}). Iniciando busca automática de recuperação...`,
            );
            await this.executarBuscaDiaria(true);
          } else {
            this.logger.log(
              `[BOT:BOOT] Bot já executou hoje (${dataHoje}). Nenhuma ação necessária.`,
            );
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.logger.error(
            `[BOT:BOOT] Erro na recuperação de boot: ${errMsg}`,
          );
          await this.systemLogService.logError(
            'Bot',
            `Erro na recuperação de boot: ${errMsg}`,
            err instanceof Error ? err.stack : undefined,
          );
        }
      })();
    }, 15000); // 15s de delay para aguardar inicialização completa
  }

  registrarCronDinamicoMultiplos(horarios: string[]) {
    // Remove o job antigo (single) se existir
    if (this.schedulerRegistry.doesExist('cron', 'botBuscaDiaria')) {
      this.schedulerRegistry.deleteCronJob('botBuscaDiaria');
    }

    // Remove os jobs multi antigos
    const jobs = this.schedulerRegistry.getCronJobs();
    jobs.forEach((value, key) => {
      if (key.startsWith('botBuscaDiaria_')) {
        this.schedulerRegistry.deleteCronJob(key);
      }
    });

    horarios.forEach((horario, index) => {
      const nomeJob = `botBuscaDiaria_${index}`;
      const [hora, minuto] = horario.split(':');
      const cronExpression = `${minuto} ${hora} * * *`;

      const job = new CronJob(cronExpression, async () => {
        this.logger.log(
          `[BOT:CRON] Cron disparado às ${horario}. Iniciando busca diária...`,
        );
        await this.executarBuscaDiaria(true);
      });

      this.schedulerRegistry.addCronJob(nomeJob, job);
      job.start();
      this.logger.log(
        `[BOT:CRON] Job registrado: ${nomeJob} | Horário: ${horario} | Expressão: ${cronExpression}`,
      );
    });
  }

  async executarBuscaDiaria(isAutomatic = false) {
    if (this.emExecucao) {
      this.logger.warn(
        '[BOT:GUARD] Bot já está em execução. Ignorando nova requisição.',
      );
      return { message: 'Bot já está em execução.' };
    }

    this.emExecucao = true;
    this.eventsService.emitDashboardUpdate();

    let timeoutId: NodeJS.Timeout | undefined;
    try {
      const timeoutMinutes = parseInt(
        process.env.BOT_CYCLE_TIMEOUT_MIN || '60',
        10,
      );
      const controller = new AbortController();
      timeoutId = setTimeout(
        () => {
          this.logger.warn(
            `Watchdog: o ciclo do bot excedeu o limite de ${timeoutMinutes} minutos e será abortado cooperativamente.`,
          );
          controller.abort();
        },
        timeoutMinutes * 60 * 1000,
      );

      return await this.executarBuscaInterna(isAutomatic, controller.signal);
    } catch (error: any) {
      this.logger.error(
        `[BOT:WATCHDOG] Erro crítico no ciclo: ${error.message}`,
      );
      throw error;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      this.emExecucao = false;
      this.eventsService.emitDashboardUpdate();
      this.oportunidadeGateway.emitBotExecutionUpdated();
    }
  }

  private async executarBuscaInterna(
    isAutomatic = false,
    signal?: AbortSignal,
  ) {
    const correlationId = randomUUID();
    const inicioExecucao = Date.now();

    this.logger.log(
      `[BOT:START] ===== NOVA EXECUÇÃO INICIADA | correlationId=${correlationId} | tipo=${isAutomatic ? 'automática' : 'manual'} =====`,
    );

    const perfis = await this.perfilBuscaModel.find({ ativo: true });
    this.logger.log(
      `[BOT:PERFIS] ${perfis.length} perfil(is) ativo(s) encontrado(s).`,
    );

    const resultados = [];
    let cicloAbortadoGlobal = false;
    const { dataInicial, dataFinal } = this.calcularJanelaDeBusca();

    this.logger.log(
      `[BOT:DATAS] Janela de busca: ${dataInicial} → ${dataFinal} (encerramento da proposta)`,
    );

    // 1. Mapear combinações únicas de Modalidade + UF
    const combinacoes = new Map<
      string,
      { modalidade: number; uf: string | undefined; perfisIds: string[] }
    >();

    // 2. Inicializar status por perfil
    const statsMap = new Map<string, any>();

    for (const perfil of perfis) {
      statsMap.set(perfil._id.toString(), {
        perfil,
        totalEncontrados: 0,
        totalNovos: 0,
        filtros: {
          descartadosFonte: 0,
          descartadosMunicipio: 0,
          descartadosPalavraChave: 0,
          descartadosCnpjOrgao: 0,
          descartadosUasg: 0,
          atualizados: 0,
        },
        erros: [],
        inicioPerfil: Date.now(),
      });

      for (const modalidade of perfil.modalidades) {
        const ufsBusca =
          perfil.ufs && perfil.ufs.length > 0 ? perfil.ufs : [undefined];
        for (let ufBusca of ufsBusca) {
          ufBusca = ufBusca ? ufBusca.trim().toUpperCase() : undefined;
          const key = `${modalidade}_${ufBusca || 'BR'}`;
          if (!combinacoes.has(key)) {
            combinacoes.set(key, { modalidade, uf: ufBusca, perfisIds: [] });
          }
          if (
            !combinacoes.get(key)!.perfisIds.includes(perfil._id.toString())
          ) {
            combinacoes.get(key)!.perfisIds.push(perfil._id.toString());
          }
        }
      }
    }

    this.logger.log(
      `[BOT:AGRUPAMENTO] ${combinacoes.size} combinação(ões) única(s) de Modalidade+UF mapeada(s).`,
    );

    // 3. Iterar sobre as combinações (1 requisição ao PNCP por combinação)
    for (const combo of combinacoes.values()) {
      if (signal?.aborted) {
        cicloAbortadoGlobal = true;
        break;
      }

      const { modalidade, uf, perfisIds } = combo;

      try {
        this.logger.log(
          `[BOT:PNCP] Buscando modalidade ${modalidade} UF ${uf || 'BR'} (Agrupado para ${perfisIds.length} perfil(is))...`,
        );
        const responseAPI =
          await this.pncpClientService.buscarContratacoesComPropostaAberta(
            {
              dataInicial,
              dataFinal,
              codigoModalidadeContratacao: modalidade,
              uf,
            },
            signal,
          );

        const rawContratacoes = responseAPI.resultados;
        this.logger.log(
          `[BOT:PNCP] Modalidade ${modalidade} UF ${uf || 'BR'} Retornado: ${rawContratacoes.length} contrataçõe(s).`,
        );

        if (responseAPI.parcial) {
          for (const pid of perfisIds) {
            const stats = statsMap.get(pid);
            stats.erros.push({
              modalidade,
              perfilNome: stats.perfil.nome,
              mensagem: `Consulta parcial. Falha irrecuperável em ${responseAPI.paginasComFalha} página(s) intermediárias.`,
              dataHora: new Date(),
            });
          }
        }

        // Deduplica por numeroControlePNCP para evitar race condition no processamento concorrente
        const seenControls = new Set<string>();
        const contratacoesUnicas = rawContratacoes.filter((raw) => {
          const ctrl = raw?.numeroControlePNCP;
          if (!ctrl) return true;
          if (seenControls.has(ctrl)) return false;
          seenControls.add(ctrl);
          return true;
        });

        const normalizar = (t: string) =>
          (t || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .trim();

        const processarContratacao = async (raw: PncpContratacaoRawDto) => {
          if (signal?.aborted) {
            return;
          }

          try {
            const opDto = mapPncpParaOportunidade(raw);
            const perfisMatched: string[] = [];

            let itensDaCompra: any = null;
            let itensFetched = false;

            for (const pid of perfisIds) {
              if (signal?.aborted) {
                return;
              }
              const stats = statsMap.get(pid);
              const perfil = stats.perfil;

              // ── FILTRO: UF / Estado ──
              if (perfil.ufs && perfil.ufs.length > 0) {
                const ufSigla = raw.unidadeOrgao?.ufSigla;
                const ufsUpper = perfil.ufs.map((u: string) => u.toUpperCase());
                if (ufSigla && !ufsUpper.includes(ufSigla.toUpperCase())) {
                  stats.filtros.descartadosMunicipio++;
                  continue;
                }
              }

              // ── FILTRO: Município/IBGE ──
              if (perfil.municipiosIbge && perfil.municipiosIbge.length > 0) {
                const ibge = raw.unidadeOrgao?.codigoIbge;
                if (ibge && !perfil.municipiosIbge.includes(ibge)) {
                  stats.filtros.descartadosMunicipio++;
                  continue;
                }
              }

              // ── FILTRO: CNPJ do Órgão ──
              if (perfil.orgaosCnpj && perfil.orgaosCnpj.length > 0) {
                const cnpj = raw.orgaoEntidade?.cnpj;
                if (cnpj && !perfil.orgaosCnpj.includes(cnpj)) {
                  stats.filtros.descartadosCnpjOrgao++;
                  continue;
                }
              }

              // ── FILTRO: UASG ──
              if (perfil.unidadesUasg && perfil.unidadesUasg.length > 0) {
                const uasg = raw.unidadeOrgao?.codigoUnidade;
                if (uasg && !perfil.unidadesUasg.includes(uasg)) {
                  stats.filtros.descartadosUasg++;
                  continue;
                }
              }

              // ── FILTRO: Fonte/Portal de Origem ──
              const usuarioNome = raw.usuarioNome;
              if (usuarioNome) {
                const fonteValida = FONTES_PERMITIDAS.some((f) =>
                  usuarioNome.toLowerCase().includes(f.toLowerCase()),
                );
                if (!fonteValida) {
                  stats.filtros.descartadosFonte++;
                  continue;
                }
              }

              // ── FILTRO: Palavras-chave ──
              if (perfil.palavrasChave && perfil.palavrasChave.length > 0) {
                const objetoCompra = normalizar(opDto.objetoCompra);

                let match = perfil.palavrasChave.some((p: string) => {
                  const keyword = normalizar(p);
                  return keyword.length > 0 && objetoCompra.includes(keyword);
                });

                const deepSearchHabilitado = true; // TODO: Mover para configuração do painel
                if (!match && deepSearchHabilitado) {
                  if (!itensFetched) {
                    itensFetched = true;
                    try {
                      this.logger.log(
                        `[BOT:DEEP] Título não bateu. Buscando itens do edital ${opDto.numeroControlePNCP}...`,
                      );
                      itensDaCompra =
                        await this.pncpClientService.buscarItensDaContratacao(
                          opDto.numeroControlePNCP,
                          signal,
                        );
                    } catch (err: any) {
                      if (
                        err?.name === 'CicloAbortadoError' ||
                        signal?.aborted
                      ) {
                        return;
                      }
                      const errMsg =
                        err instanceof Error ? err.message : String(err);
                      this.logger.warn(
                        `[BOT:DEEP] Erro ao buscar itens de ${opDto.numeroControlePNCP}: ${errMsg}`,
                      );
                      itensDaCompra = [];
                    }
                  }

                  if (itensDaCompra && itensDaCompra.length > 0) {
                    match = itensDaCompra.some((item: any) => {
                      const descItem = normalizar(String(item.descricao || ''));
                      return perfil.palavrasChave.some((p: string) => {
                        const keyword = normalizar(p);
                        return keyword.length > 0 && descItem.includes(keyword);
                      });
                    });
                  }
                }

                if (!match) {
                  stats.filtros.descartadosPalavraChave++;
                  continue;
                }
              }

              stats.totalEncontrados++;
              perfisMatched.push(pid);
            }

            if (signal?.aborted) {
              return;
            }

            // Se ao menos 1 perfil deu match, processa DB centralizado 1 única vez
            if (perfisMatched.length > 0) {
              const existe = await this.oportunidadeModel.findOne({
                numeroControlePNCP: opDto.numeroControlePNCP,
              });

              if (!existe) {
                const created = await this.oportunidadeModel.create(opDto);
                this.oportunidadeGateway.emitOportunidadeUpdate(created);
                for (const pid of perfisMatched) {
                  statsMap.get(pid).totalNovos++;
                }

                // Dispara a sincronização de itens em background "fire-and-forget"
                this.oportunidadeService
                  .sincronizarItens(created._id.toString())
                  .catch((err) => {
                    this.logger.warn(
                      `[BOT] Erro silencioso ao sincronizar itens do edital ${created.numeroControlePNCP}: ${err.message}`,
                    );
                  });
              } else {
                await this.oportunidadeModel.updateOne(
                  { numeroControlePNCP: opDto.numeroControlePNCP },
                  {
                    $set: {
                      situacaoCompraNome: opDto.situacaoCompraNome,
                      dataEncerramentoProposta: opDto.dataEncerramentoProposta,
                      valorTotalEstimado: opDto.valorTotalEstimado,
                    },
                  },
                );
                for (const pid of perfisMatched) {
                  statsMap.get(pid).filtros.atualizados++;
                }
              }

              // Inserir Orgão se não existir
              if (opDto.orgaoCnpj) {
                const orgaoExiste = await this.orgaoModel.findOne({
                  cnpj: opDto.orgaoCnpj,
                });
                if (!orgaoExiste) {
                  await this.orgaoModel.create({
                    cnpj: opDto.orgaoCnpj,
                    nome: opDto.orgaoNome,
                    origem: 'bot',
                  });
                }
              }
            }
          } catch (itemErr: any) {
            if (itemErr?.name === 'CicloAbortadoError' || signal?.aborted) {
              return;
            }
            const numControle = raw?.numeroControlePNCP || 'desconhecido';
            await this.syncFailureLogger.registrarFalha({
              jobName: 'automacao-pncp',
              itemId: numControle,
              stage: 'processar_oportunidade',
              error:
                itemErr instanceof Error ? itemErr : new Error(String(itemErr)),
              inputSnapshot: raw,
            });
          }
        };

        // Worker pool com concorrência controlada (alinhado ao MAX_BACKGROUND=2 do PncpClientService)
        const concurrency = Math.min(2, Math.max(1, contratacoesUnicas.length));
        let nextIndex = 0;
        const workers = Array.from({ length: concurrency }, async () => {
          while (nextIndex < contratacoesUnicas.length) {
            if (signal?.aborted) {
              return;
            }
            const current = nextIndex++;
            await processarContratacao(contratacoesUnicas[current]);
          }
        });
        await Promise.all(workers);

        if (signal?.aborted) {
          this.logger.warn(
            `[BOT:ABORT] Modalidade ${modalidade} UF ${uf || 'BR'} interrompida por timeout durante processamento.`,
          );
          for (const pid of perfisIds) {
            const stats = statsMap.get(pid);
            stats.erros.push({
              modalidade,
              perfilNome: stats.perfil.nome,
              mensagem:
                'Ciclo abortado por timeout durante análise dos editais.',
              dataHora: new Date(),
            });
          }
          cicloAbortadoGlobal = true;
          break;
        }
      } catch (err: any) {
        if (err.name === 'CicloAbortadoError') {
          this.logger.warn(
            `[BOT:ABORT] Modalidade ${modalidade} UF ${uf || 'BR'} abortada.`,
          );
          for (const pid of perfisIds) {
            const stats = statsMap.get(pid);
            stats.erros.push({
              modalidade,
              perfilNome: stats.perfil.nome,
              mensagem: 'Ciclo abortado por timeout.',
              dataHora: new Date(),
            });
          }
          cicloAbortadoGlobal = true;
          break; // Sai do loop de combinacoes
        }

        const errMsg = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `[BOT:ERRO] Modalidade ${modalidade} UF ${uf || 'BR'} falhou: ${errMsg}`,
        );
        for (const pid of perfisIds) {
          const stats = statsMap.get(pid);
          stats.erros.push({
            modalidade,
            perfilNome: stats.perfil.nome,
            mensagem: errMsg,
            stack: err instanceof Error ? err.stack : undefined,
            dataHora: new Date(),
          });
        }
      }
    }

    // 4. Salvar histórico de execução por perfil
    for (const stats of statsMap.values()) {
      const {
        perfil,
        totalEncontrados,
        totalNovos,
        filtros,
        erros,
        inicioPerfil,
      } = stats;
      const duracaoMs = Date.now() - inicioPerfil;

      const totalBruto =
        totalEncontrados +
        filtros.descartadosFonte +
        filtros.descartadosMunicipio +
        filtros.descartadosPalavraChave +
        filtros.descartadosCnpjOrgao +
        filtros.descartadosUasg;

      this.logger.log(
        `[BOT:PERFIL] ── Perfil "${perfil.nome}" concluído em ${duracaoMs}ms | ` +
          `Bruto: ${totalBruto} | UF/IBGE: ${filtros.descartadosMunicipio} | CNAE/Palavra: ${filtros.descartadosPalavraChave} | Duplicados(Atz): ${filtros.atualizados} | Criados: ${totalNovos} ──`,
      );

      if (totalBruto === 0 || totalNovos === 0) {
        this.zeroYieldCycles++;
        if (this.zeroYieldCycles >= 3) {
          await this.systemLogService.logWarn(
            'Bot',
            `Bot teve 0 retorno bruto ou 0 criados por ${this.zeroYieldCycles} ciclos no perfil ${perfil.nome}.`,
          );
        }
      } else {
        this.zeroYieldCycles = 0;
      }

      const jaTemErroAborto = erros.some(
        (e: BotErroExecucao) =>
          typeof e?.mensagem === 'string' &&
          e.mensagem.toLowerCase().includes('ciclo abortado'),
      );

      const execucao = await this.botExecucaoModel.create({
        correlationId,
        perfilBuscaId: perfil._id,
        perfilNome: perfil.nome,
        totalEncontrados,
        totalNovos,
        duracaoMs,
        filtros,
        erros:
          cicloAbortadoGlobal && !jaTemErroAborto
            ? [
                ...erros,
                {
                  perfilNome: perfil.nome,
                  mensagem:
                    'Ciclo abortado por timeout antes de concluir este perfil.',
                  dataHora: new Date(),
                } as BotErroExecucao,
              ]
            : erros,
      });
      resultados.push(execucao);
    }

    const duracaoTotalMs = Date.now() - inicioExecucao;

    if (isAutomatic) {
      const hojeDate = new Date();
      const dataHoje = `${hojeDate.getFullYear()}-${String(hojeDate.getMonth() + 1).padStart(2, '0')}-${String(hojeDate.getDate()).padStart(2, '0')}`;
      await this.configService.setUltimaExecucao(dataHoje);
      this.logger.log(
        `[BOT:END] ===== EXECUÇÃO AUTOMÁTICA CONCLUÍDA em ${duracaoTotalMs}ms | correlationId=${correlationId} | Data registrada: ${dataHoje} =====`,
      );
    } else {
      this.logger.log(
        `[BOT:END] ===== EXECUÇÃO MANUAL CONCLUÍDA em ${duracaoTotalMs}ms | correlationId=${correlationId} =====`,
      );
    }

    return resultados;
  }

  isExecucao(): boolean {
    return this.emExecucao;
  }

  public calcularJanelaDeBusca(): {
    dataInicial: string;
    dataFinal: string;
    dataInicialDate: Date;
    dataFinalDate: Date;
  } {
    const windowDaysForward = parseInt(
      process.env.BOT_WINDOW_DAYS_FORWARD || '45',
      10,
    );
    const dataFinalDate = new Date();
    dataFinalDate.setDate(dataFinalDate.getDate() + windowDaysForward);
    const yyyyF = dataFinalDate.getFullYear();
    const mmF = String(dataFinalDate.getMonth() + 1).padStart(2, '0');
    const ddF = String(dataFinalDate.getDate()).padStart(2, '0');
    const dataFinal = `${yyyyF}${mmF}${ddF}`;

    const windowDaysBack = parseInt(
      process.env.BOT_WINDOW_DAYS_BACK || '20',
      10,
    );
    const dataInicialDate = new Date();
    dataInicialDate.setDate(dataInicialDate.getDate() - windowDaysBack);
    const yyyyI = dataInicialDate.getFullYear();
    const mmI = String(dataInicialDate.getMonth() + 1).padStart(2, '0');
    const ddI = String(dataInicialDate.getDate()).padStart(2, '0');
    const dataInicial = `${yyyyI}${mmI}${ddI}`;

    return { dataInicial, dataFinal, dataInicialDate, dataFinalDate };
  }
}
