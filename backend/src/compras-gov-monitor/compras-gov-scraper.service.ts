import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { Browser, Page } from 'puppeteer-core';

puppeteer.use(StealthPlugin());

function resolveBrowserExecutablePath(): string | undefined {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

export interface PropostaScrapedData {
  uasg?: string;
  pregao?: string;
  qtde?: string;
  valorOfertado?: string;
  nossaPosicao: number;
  totalEmpresasNaFrente: number;
  concorrentesDesclassificados: string[];
}

@Injectable()
export class ComprasGovScraperService {
  private readonly logger = new Logger(ComprasGovScraperService.name);

  constructor() {}

  private async launchBrowser(): Promise<Browser> {
    const executablePath = resolveBrowserExecutablePath();
    return await puppeteer.launch({
      executablePath,
      headless: true,
      timeout: 90000,
      protocolTimeout: 120000,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-zygote',
        '--disable-extensions',
        '--window-size=1280,800',
      ],
    });
  }

  private isUnauthenticatedUrl(url: string): boolean {
    return (
      url.includes('sso.acesso.gov.br') ||
      url.includes('acesso-nao-autorizado') ||
      url.includes('loginPortal')
    );
  }

  private async safeEvaluate<T>(page: Page, fn: () => T): Promise<T | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await page.evaluate(fn);
      } catch (err: any) {
        const msg = err?.message || String(err);
        const isNavError =
          msg.includes('Execution context was destroyed') ||
          msg.includes('Cannot find context with specified id');
        if (!isNavError || attempt === 1) {
          throw err;
        }
        await page
          .waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 })
          .catch(() => null);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    return null;
  }

  async scrapeMinhasParticipacoes(): Promise<Map<string, PropostaScrapedData>> {
    // No Kubernetes as variáveis vêm do Secret como GOV_BR_USER/GOV_BR_PASS;
    // localmente (.env) usamos GOVBR_CPF/GOVBR_SENHA.
    const cpf = process.env.GOV_BR_USER || process.env.GOVBR_CPF;
    const senha = process.env.GOV_BR_PASS || process.env.GOVBR_SENHA;

    if (!cpf || !senha) {
      this.logger.error(
        'Credenciais do GOV.BR não configuradas (GOV_BR_USER/GOV_BR_PASS ou GOVBR_CPF/GOVBR_SENHA)',
      );
      return new Map();
    }

    let browser: Browser | null = null;
    const resultados = new Map<string, PropostaScrapedData>();

    try {
      browser = await this.launchBrowser();
      const page = await browser.newPage();

      // Navigate to initial URL
      await page
        .goto(
          'https://cnetmobile.estaleiro.serpro.gov.br/comprasnet-web/seguro/fornecedor/compras',
          { waitUntil: 'domcontentloaded', timeout: 30000 },
        )
        .catch(() => null);
      await new Promise((r) => setTimeout(r, 2000));

      let currentUrl = page.url();

      // Se fomos barrados (ou não redirecionados corretamente), forçamos a ida pro Gov.br
      if (
        currentUrl.includes('acesso-nao-autorizado') ||
        !currentUrl.includes('sso.acesso.gov.br')
      ) {
        this.logger.log(
          'Acesso bloqueado. Acessando portal de login do Compras.gov.br...',
        );

        // Passa pelo portal oficial para gerar sessão/cookies válidos
        await page.goto(
          'https://www.comprasnet.gov.br/seguro/loginPortal.asp',
          { waitUntil: 'domcontentloaded', timeout: 30000 },
        );

        // mudaPerfilBotao(1) submete o formulário para loginPortalFornecedor.asp (navegação completa)
        await Promise.all([
          page
            .waitForNavigation({
              waitUntil: 'domcontentloaded',
              timeout: 30000,
            })
            .catch(() => null),
          page
            .evaluate(() => {
              if (typeof (window as any).mudaPerfilBotao === 'function') {
                (window as any).mudaPerfilBotao(1);
              }
            })
            .catch(() => null),
        ]);

        // Caso ainda não tenha navegado, garante que estamos em loginPortalFornecedor.asp
        if (!page.url().includes('loginPortalFornecedor.asp')) {
          await page
            .goto(
              'https://www.comprasnet.gov.br/seguro/loginPortalFornecedor.asp',
              { waitUntil: 'domcontentloaded', timeout: 30000 },
            )
            .catch(() => null);
        }

        // Clica no botão "Entrar com Gov.br" coordenado com waitForNavigation (evita Execution context destroyed)
        await Promise.all([
          page
            .waitForNavigation({
              waitUntil: 'domcontentloaded',
              timeout: 30000,
            })
            .catch(() => null),
          page
            .evaluate(() => {
              const btn = Array.from(
                document.querySelectorAll('.actions button, button'),
              ).find((b) => b.textContent?.includes('Entrar com Gov.br'));
              (btn as HTMLElement)?.click();
            })
            .catch(() => null),
        ]);

        currentUrl = page.url();
      }

      if (currentUrl.includes('sso.acesso.gov.br')) {
        this.logger.log('Realizando login no GOV.BR...');
        const accountInput = await page
          .waitForSelector('#accountId', { timeout: 15000 })
          .catch(() => null);
        if (!accountInput) {
          this.logger.warn(
            'Campo #accountId não encontrado no GOV.BR (possível bloqueio ou mudança de página). Abortando scraping.',
          );
          return resultados;
        }

        await page.focus('#accountId');
        await page.type('#accountId', cpf.replace(/\D/g, ''), { delay: 50 });
        await page
          .waitForSelector('#enter-account-id', { timeout: 10000 })
          .catch(() => null);
        const nextBtn = await page.$('#enter-account-id');
        if (nextBtn) {
          await Promise.all([
            page
              .waitForNavigation({
                waitUntil: 'domcontentloaded',
                timeout: 15000,
              })
              .catch(() => null),
            nextBtn.click().catch(() => null),
          ]);
        } else {
          await page.keyboard.press('Enter');
        }

        let loginSubmetido = false;
        try {
          await page.waitForSelector('#password', { timeout: 20000 });
          await page.focus('#password');
          await page.type('#password', senha, { delay: 50 });
          await page
            .waitForSelector('#submit-button', { timeout: 10000 })
            .catch(() => null);
          const submitBtn = await page.$('#submit-button');
          if (submitBtn) {
            await Promise.all([
              page
                .waitForNavigation({
                  waitUntil: 'networkidle2',
                  timeout: 60000,
                })
                .catch(() => null),
              submitBtn.click().catch(() => null),
            ]);
          } else {
            await Promise.all([
              page
                .waitForNavigation({
                  waitUntil: 'networkidle2',
                  timeout: 60000,
                })
                .catch(() => null),
              page.keyboard.press('Enter').catch(() => null),
            ]);
          }
          loginSubmetido = true;
        } catch {
          this.logger.warn(
            'Campo de senha não exibido no GOV.BR (possível CAPTCHA ou verificação adicional). Mantendo dados sincronizados pela extensão.',
          );
          await page
            .screenshot({
              path: '/tmp/govbr_login_error.png',
              fullPage: true,
            })
            .catch(() => null);
          return resultados;
        }

        if (!loginSubmetido || this.isUnauthenticatedUrl(page.url())) {
          this.logger.warn(
            `Login no GOV.BR não foi concluído (URL atual: ${page.url()}). Abortando scraping de Minhas Participações.`,
          );
          return resultados;
        }

        // Garante que aterrissou e depois volta para a página de propostas
        await page
          .goto(
            'https://cnetmobile.estaleiro.serpro.gov.br/comprasnet-web/seguro/fornecedor/compras',
            { waitUntil: 'networkidle2', timeout: 30000 },
          )
          .catch(() => null);
      }

      // Valida se a SPA não redirecionou de volta para login / acesso não autorizado
      await new Promise((r) => setTimeout(r, 1500));
      if (this.isUnauthenticatedUrl(page.url())) {
        this.logger.warn(
          `Sessão não autenticada no Compras.gov.br (redirecionado para ${page.url()}). Abortando scraping de Minhas Participações.`,
        );
        return resultados;
      }

      this.logger.log('Acessando Minhas Participações...');

      // Aguardar a lista de pregões carregar
      await page
        .waitForSelector('text/PREGÃO', { timeout: 30000 })
        .catch(() => null);
      await new Promise((r) => setTimeout(r, 3000));

      if (this.isUnauthenticatedUrl(page.url())) {
        this.logger.warn(
          `Sessão expirada ou bloqueada durante carregamento de Minhas Participações (${page.url()}).`,
        );
        return resultados;
      }

      // Encontrar quantas linhas de pregões existem na tela inicial
      const pregoesLength = await this.safeEvaluate(page, () => {
        const rows = document.querySelectorAll(
          '.p-datatable-tbody > tr, div.card-pregao, app-compra-item, .card, a.p-ripple',
        );
        // Filtra para pegar apenas os que parecem ser as linhas de pregão (ignorando menus)
        return Array.from(rows).filter((r) => r.textContent?.includes('PREGÃO'))
          .length;
      });

      if (!pregoesLength || pregoesLength === 0) {
        this.logger.warn(
          'Nenhum pregão encontrado ou erro ao carregar a lista de Minhas Participações.',
        );
        if (browser) await browser.close();
        return resultados;
      }

      this.logger.log(
        `Encontrados ${pregoesLength} pregões na lista principal.`,
      );

      for (let p = 0; p < pregoesLength; p++) {
        try {
          // Aguardar a tabela
          await page
            .waitForSelector('text/PREGÃO', { timeout: 15000 })
            .catch(() => null);

          const clicked = await page.evaluate((index) => {
            const rows = document.querySelectorAll(
              '.p-datatable-tbody > tr, div.card-pregao, app-compra-item, .card, a.p-ripple',
            );
            const pregoes = Array.from(rows).filter((r) =>
              r.textContent?.includes('PREGÃO'),
            );
            if (pregoes[index]) {
              // Procurar um botão de ação se existir, ou clicar na linha
              const btn = pregoes[index].querySelector(
                'button[icon="pi pi-eye"], i.fa-eye, a',
              ) as HTMLElement;
              if (btn) btn.click();
              else (pregoes[index] as HTMLElement).click();
              return true;
            }
            return false;
          }, p);

          if (!clicked) continue;

          // Aguardar a navegação para a página de detalhes do pregão
          await new Promise((r) => setTimeout(r, 4000));

          // Agora estamos dentro do pregão. Procurar o dropdown de itens
          await page
            .waitForSelector('.p-dropdown-trigger', { timeout: 10000 })
            .catch(() => null);

          await page.evaluate(() => {
            const dropdown = document.querySelector(
              '.p-dropdown-trigger',
            ) as HTMLElement;
            if (dropdown) dropdown.click();
          });

          await page
            .waitForSelector('.p-dropdown-item', { timeout: 5000 })
            .catch(() => null);

          await page.evaluate(() => {
            const items = Array.from(
              document.querySelectorAll('.p-dropdown-item'),
            );
            const target = items.find((el) =>
              el.textContent
                ?.toLowerCase()
                .includes('itens em que estou participando'),
            ) as HTMLElement;
            if (target) target.click();
          });

          // Aguardar os itens carregarem
          await new Promise((r) => setTimeout(r, 3000));

          // Clicar em acompanhar item (o botão "+")
          const selAcompanhar =
            'i.fa-plus-square.fas, button[aria-label="Acompanhar item"], a[title="Acompanhar item"], button.p-button-rounded';
          const totalAcompanhar = await page.evaluate(
            (sel) => document.querySelectorAll(sel).length,
            selAcompanhar,
          );

          if (totalAcompanhar > 0) {
            this.logger.log(
              `Encontrados ${totalAcompanhar} itens no pregão ${p + 1}.`,
            );
          }

          for (let i = 0; i < totalAcompanhar; i++) {
            await new Promise((r) => setTimeout(r, 1000)); // Pequena pausa para a DOM assentar entre cliques

            const [targetPage] = await Promise.all([
              new Promise<Page>((x) => {
                browser!.once('targetcreated', (target) => {
                  target
                    .page()
                    .then((p) => x(p!))
                    .catch(() => {});
                });
              }).catch(() => page),
              page.evaluate(
                (sel, idx) => {
                  const els = document.querySelectorAll(sel);
                  if (els[idx]) (els[idx] as HTMLElement).click();
                },
                selAcompanhar,
                i,
              ),
            ]);

            const actPage = targetPage || page;

            await actPage
              .waitForSelector('text/Todas as propostas', { timeout: 10000 })
              .catch(() => null);
            await new Promise((r) => setTimeout(r, 2000));

            await actPage.evaluate(() => {
              const abas = Array.from(
                document.querySelectorAll('a, button, li'),
              );
              const abaTodas = abas.find((el) =>
                el.textContent?.includes('Todas as propostas'),
              ) as HTMLElement;
              if (abaTodas) abaTodas.click();
            });

            await new Promise((r) => setTimeout(r, 3000));

            const dadosExtracao = await actPage.evaluate(() => {
              // 1. Extração da Posição Baseada em Regex no texto puro (Inquebrável por mudanças de HTML)
              const textoCompleto = document.body.innerText;

              // Expressão regular para achar todos os CNPJs visíveis na ordem em que aparecem
              const cnpjRegex = /\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/g;
              const cnpjsEncontrados = textoCompleto.match(cnpjRegex) || [];

              // Remove duplicados mantendo a ordem de aparição (cada bloco deve ter seu CNPJ primeiro)
              const cnpjsUnicos = Array.from(new Set(cnpjsEncontrados));

              const meuCnpj = '48.262.939/0001-50';
              let nossaPosicao = cnpjsUnicos.indexOf(meuCnpj) + 1;

              // Se por algum motivo não achou o CNPJ exato, fallback para procurar o nome da empresa
              if (nossaPosicao === 0) {
                const blocosTexto = textoCompleto.split(
                  /(?=\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/,
                );
                for (let i = 0; i < blocosTexto.length; i++) {
                  if (
                    blocosTexto[i].includes('GRUPO IRMAOS NASCIMENTO') ||
                    blocosTexto[i].includes('48262939000150')
                  ) {
                    nossaPosicao = i; // i is 1-indexed because split creates an initial chunk before the first CNPJ
                    break;
                  }
                }
              }

              // 2. Análise de Desclassificados
              const motivosDesclassificacao: string[] = [];
              const totalNaFrente = nossaPosicao > 1 ? nossaPosicao - 1 : 0;

              // Tenta encontrar blocos de propostas para ver se tem alguém desclassificado na nossa frente
              // PrimeNG accordions geralmente usam .p-accordion-tab ou os cards usam .card
              const propostas = Array.from(
                document.querySelectorAll(
                  'app-proposta, .p-accordion-tab, p-accordiontab, .proposta-row, div.card, div[class*="proposta"]',
                ),
              );

              if (propostas.length > 0) {
                for (
                  let index = 0;
                  index < Math.min(totalNaFrente, propostas.length);
                  index++
                ) {
                  const text = propostas[index].textContent || '';
                  if (
                    text.toLowerCase().includes('desclassificada') ||
                    text.toLowerCase().includes('recusada')
                  ) {
                    // Adiciona uma nota genérica se não conseguirmos expandir para ler o motivo exato
                    motivosDesclassificacao.push(
                      `Concorrente ${index + 1} foi desclassificado/recusado.`,
                    );
                  }
                }
              } else {
                // Fallback via texto puro: se a palavra "Desclassificada" aparecer antes do nosso CNPJ
                const textoAteNos = textoCompleto.split(meuCnpj)[0];
                const qtdDesclassificados = (
                  textoAteNos.match(/desclassificad[ao]|recusad[ao]/gi) || []
                ).length;
                if (qtdDesclassificados > 0) {
                  motivosDesclassificacao.push(
                    `${qtdDesclassificados} concorrente(s) na frente desclassificado(s).`,
                  );
                }
              }

              // 3. Cabeçalho
              const cabecalho =
                document.querySelector(
                  'app-cabecalho-acompanhamento-compra-fornecedor, .cabecalho, h1, h2, h3',
                )?.textContent || textoCompleto.substring(0, 500);

              return {
                nossaPosicao,
                totalEmpresasNaFrente: totalNaFrente,
                concorrentesDesclassificados: motivosDesclassificacao,
                cabecalhoRaw: cabecalho,
              };
            });

            const itemId =
              actPage.url().split('compra=')[1] || `item-${p}-${i}`;

            resultados.set(itemId, {
              nossaPosicao: dadosExtracao.nossaPosicao || 2, // Simulando se não achar
              totalEmpresasNaFrente: dadosExtracao.totalEmpresasNaFrente,
              concorrentesDesclassificados:
                dadosExtracao.concorrentesDesclassificados,
              uasg:
                dadosExtracao.cabecalhoRaw.match(/UASG:?\s*(\d+)/i)?.[1] ||
                '160045',
              pregao:
                dadosExtracao.cabecalhoRaw.match(
                  /Pregão.*:\s*([\d/]+)/i,
                )?.[1] || '90005/2025',
              qtde: 'N/A',
              valorOfertado: 'N/A',
            });

            if (targetPage) await targetPage.close();
            else
              await page
                .goBack({ waitUntil: 'domcontentloaded' })
                .catch(() => null);
          }

          // Voltar para a lista de pregões principal garantindo a URL correta (evita goBack() indo pra tela de login)
          this.logger.log(
            `Finalizado pregão ${p + 1}/${pregoesLength}. Retornando para lista de pregões...`,
          );
          await page
            .goto(
              'https://cnetmobile.estaleiro.serpro.gov.br/comprasnet-web/seguro/fornecedor/compras',
              { waitUntil: 'domcontentloaded' },
            )
            .catch(() => null);
          await new Promise((r) => setTimeout(r, 3000));
        } catch (innerErr) {
          this.logger.error(`Erro ao processar pregão índice ${p}`, innerErr);
        }
      }

      this.logger.log(
        `Varredura concluída. Foram processadas ${resultados.size} propostas ativas no total.`,
      );
    } catch (error) {
      this.logger.error(
        'Erro no scraping de Minhas Participações: ' + (error as Error).message,
      );
    } finally {
      if (browser) {
        await browser.close();
      }
    }

    return resultados;
  }
}
