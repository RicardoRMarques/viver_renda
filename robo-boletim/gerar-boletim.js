/**
 * gerar-boletim.js
 * ------------------------------------------------------------------
 * Gera o "Boletim de Mercado" diário (arquivo HTML autônomo, no mesmo
 * layout do template original) combinando 3 arquivos que os robôs já
 * existentes do site produzem no repositório:
 *
 *   - indices.json   → Ibovespa, Dólar, Euro, Bitcoin, Selic, IPCA...
 *   - noticias.json   → { destaques: [...], top3: [...] } — dois grupos
 *     separados (Investing.com por categoria FIIs/Ações/Economia, e
 *     InfoMoney/Money Times), pra "Destaques da Bolsa" e "Top 3 Notícias"
 *     não mostrarem sempre as mesmas 3 manchetes repetidas.
 *   - ranking.json    → rankings de ações e FIIs (DY, valor de mercado...)
 *
 * Esses 3 arquivos são lidos diretamente da raiz do repositório — este
 * script NÃO chama nenhuma API de dados de mercado. Ele só formata e
 * monta o HTML. Por isso, o workflow do GitHub Actions precisa rodar
 * DEPOIS que esses 3 arquivos já tiverem sido atualizados no dia (veja o
 * comentário no arquivo do workflow sobre ajustar o horário/ordem).
 *
 * Única ressalva: o script confere o carimbo `coletado_em` do
 * indices.json e, se o checkout tiver entregado uma cópia velha, busca o
 * mesmo arquivo publicado no site antes de desistir (ver o bloco
 * "Frescor do indices.json"). É rede, mas não é fonte nova de dado.
 *
 * Saída:
 *   - boletins/Boletim_de_Mercado_DD-MM-AAAA.html   (o boletim do dia)
 *   - boletins/index.json                            (lista dos últimos
 *     boletins, usada pelo site para montar a listinha "boletins da
 *     semana" com o botão de compartilhar)
 *   - sitemap.xml                                    (na raiz do site —
 *     lista a home + todo boletim ainda ativo, pro Google indexar. Como
 *     boletins são apagados automaticamente depois de 7 dias, o sitemap
 *     é regenerado do zero a cada execução — nunca fica desatualizado
 *     nem precisa de manutenção manual)
 *
 * Retenção: qualquer boletim com mais de 7 dias é apagado automaticamente
 * (arquivo .html + entrada no index.json), então o repositório nunca
 * acumula boletins antigos.
 * ------------------------------------------------------------------
 * COMO PERSONALIZAR "Destaques da Bolsa" e "Alerta de Risco":
 * Esses dois blocos são editoriais/opinativos (não dá para extrair só
 * de números). Se existir um arquivo `boletim-editorial.json` na raiz
 * do repositório (ver `boletim-editorial.exemplo.json`), o robô usa o
 * conteúdo de lá. Se não existir, ele gera um fallback automático
 * neutro (repete as manchetes das notícias e usa um aviso genérico),
 * para nunca travar a geração do boletim.
 * ------------------------------------------------------------------
 */

const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..'); // raiz do repositório
const PASTA_BOLETINS = path.join(RAIZ, 'boletins');
const DIAS_RETENCAO = 31; // ~1 mês — dá margem pro mês mais longo (31 dias)

// ---------- Utilidades de data ----------
function agoraSaoPaulo() {
  // Brasil não tem horário de verão desde 2019 → BRT = UTC-3 o ano todo.
  const agoraUtc = new Date();
  return new Date(agoraUtc.getTime() - 3 * 60 * 60 * 1000);
}

function formatarDataArquivo(data) {
  const dd = String(data.getUTCDate()).padStart(2, '0');
  const mm = String(data.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = data.getUTCFullYear();
  return `${dd}-${mm}-${yyyy}`;
}

// Calcula o último dia útil ANTES da data informada, pulando sábado e
// domingo — assim, numa segunda-feira, o "fechamento" aponta corretamente
// para a sexta-feira anterior (a bolsa não funciona no fim de semana).
// Não tem calendário de feriados (isso exigiria uma fonte de dados à
// parte), mas já corrige o caso mais comum e mais visível: a virada do
// fim de semana.
function ultimoDiaUtilAntesDe(data) {
  let candidato = new Date(data.getTime() - 24 * 60 * 60 * 1000);
  while (candidato.getUTCDay() === 0 || candidato.getUTCDay() === 6) {
    candidato = new Date(candidato.getTime() - 24 * 60 * 60 * 1000);
  }
  return candidato;
}

function formatarDataExtenso(data) {
  const dias = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];
  const diaSemana = dias[data.getUTCDay()];
  const dd = String(data.getUTCDate()).padStart(2, '0');
  const meses = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const mm = meses[data.getUTCMonth()];
  const yyyy = data.getUTCFullYear();
  return `${diaSemana.charAt(0).toUpperCase()}${diaSemana.slice(1)}, ${dd} de ${mm.charAt(0).toUpperCase()}${mm.slice(1)} de ${yyyy}`;
}

// ---------- Leitura segura dos arquivos-fonte ----------
function lerJsonSeExistir(caminho, fallback) {
  try {
    const conteudo = fs.readFileSync(caminho, 'utf-8');
    return JSON.parse(conteudo);
  } catch (e) {
    console.warn(`[boletim] Aviso: não consegui ler ${path.basename(caminho)} (${e.message}). Usando fallback vazio.`);
    return fallback;
  }
}

// ---------- Frescor do indices.json ----------
// Em 17/09/2026 o boletim saiu com a Selic em 14,00% depois de o Copom já
// ter cortado para 13,75% — e não só a Selic: o boletim do dia 17 era
// cópia exata do dia 16, número por número (Ibovespa 186.502,64 ▲0,54%,
// que era o fechamento do dia 15).
//
// O gerador estava certo. Rodando ele à mão contra o indices.json real do
// repositório, ele produz 13,75% e o fechamento do dia 16. O que falhou
// foi o que chegou ao runner: o `actions/checkout` entregou uma árvore
// velha. Isso acontece porque, em evento `schedule`, o checkout se fixa no
// SHA do momento em que o GitHub CRIOU a execução, não no momento em que
// ela de fato rodou — e a fila do Actions atrasa esse intervalo em horas
// (medido nos próprios boletins: cron às 3h05, execuções às 6h10, 8h24,
// 9h36, 10h19...). Nesse intervalo o robô de coleta commita várias vezes,
// e o boletim não enxerga nada disso.
//
// Daí duas defesas, nesta ordem:
//
//   1. o workflow agora faz `git reset --hard origin/main` antes de gerar
//      (é a correção de raiz — ver boletim.yml);
//   2. este arquivo confere o carimbo `coletado_em` que o robô de coleta
//      grava em cada item. Se o que veio no checkout estiver velho, ele
//      busca a cópia publicada no site; se ela também estiver velha,
//      ABORTA em vez de publicar números errados.
//
// O item 2 é o cinto de segurança: mesmo que o checkout volte a falhar por
// um motivo que ninguém previu, o pior caso vira "workflow falhou e me
// avisou por e-mail", não "boletim errado no WhatsApp dos assinantes".

// Idade máxima tolerada. O robô de coleta É AGENDADO pra rodar a cada 15
// min, dia e noite — mas, medido em 04/11/2026 no histórico real de
// execuções, o GitHub atrasa/pula agendamentos tão frequentes em períodos
// de carga alta, e o intervalo real entre execuções já chegou a ~10h. 6h
// cobre a maioria dos casos; quando não cobre, a auto-cura abaixo (acordar
// o robô via API) é a segunda linha de defesa antes de desistir.
const HORAS_MAX_INDICES = 6;
const URL_INDICES_PUBLICADO = 'https://viverderenda.dev.br/indices.json';

// ---------- Auto-cura: acorda o robô de coleta se as duas fontes vierem velhas ----------
// GITHUB_TOKEN só existe quando este script roda dentro do próprio GitHub
// Actions (boletim.yml passa secrets.GITHUB_TOKEN); rodando local (fora do
// Actions) essas variáveis ficam undefined e a auto-cura é pulada de
// propósito — sem token não tem como disparar nem checar status de nada.
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY; // "dono/repo" — já vem pronto no runner
const MINUTOS_MAX_ESPERA_AUTOCURA = 6;
const INTERVALO_POLL_AUTOCURA_MS = 15000;

function dormir(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function chamarApiGithub(caminho, opcoes = {}) {
  return fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}${caminho}`, {
    ...opcoes,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opcoes.headers || {}),
    },
  });
}

// Dispara coletar-fiis.yml pela API (sem o ranking — é lento e o boletim
// não usa) e espera até MINUTOS_MAX_ESPERA_AUTOCURA por uma execução nova
// (criada depois do disparo) terminar. Devolve true só se achou e esperou
// essa execução terminar — não garante que o indices.json ficou fresco,
// isso quem confere é carregarIndices() de novo depois.
async function dispararColetaEEsperar() {
  const antesDoDisparo = Date.now();
  console.log('[boletim] indices.json velho nas duas fontes — tentando acordar o robô de coleta (coletar-fiis.yml) via API...');

  let respDisparo;
  try {
    respDisparo = await chamarApiGithub('/actions/workflows/coletar-fiis.yml/dispatches', {
      method: 'POST',
      body: JSON.stringify({ ref: 'main', inputs: { incluir_ranking: 'false' } }),
    });
  } catch (e) {
    console.warn(`[boletim] Falha de rede disparando o robô de coleta: ${e.message}. Seguindo sem auto-cura.`);
    return false;
  }
  if (respDisparo.status !== 204) {
    console.warn(`[boletim] Não consegui disparar o robô de coleta (HTTP ${respDisparo.status}). Seguindo sem auto-cura.`);
    return false;
  }

  const prazoFinal = Date.now() + MINUTOS_MAX_ESPERA_AUTOCURA * 60000;
  let ultimaRunVista = null;
  while (Date.now() < prazoFinal) {
    await dormir(INTERVALO_POLL_AUTOCURA_MS);
    try {
      const respRuns = await chamarApiGithub('/actions/workflows/coletar-fiis.yml/runs?event=workflow_dispatch&per_page=5');
      const dadosRuns = await respRuns.json();
      // "- 5000": folga pequena pro relógio do servidor da API não bater
      // 1:1 com o Date.now() daqui.
      const candidata = (dadosRuns.workflow_runs || []).find(r => Date.parse(r.created_at) >= antesDoDisparo - 5000);
      if (candidata) {
        ultimaRunVista = candidata;
        if (candidata.status === 'completed') {
          const segundos = ((Date.now() - antesDoDisparo) / 1000).toFixed(0);
          console.log(`[boletim] Execução disparada (#${candidata.run_number}) terminou — ${candidata.conclusion} em ${segundos}s.`);
          return true;
        }
      }
    } catch (e) {
      console.warn(`[boletim] Erro checando status da execução disparada: ${e.message}`);
    }
  }
  console.warn(`[boletim] A execução disparada${ultimaRunVista ? ` (#${ultimaRunVista.run_number}, status "${ultimaRunVista.status}")` : ''} não terminou em ${MINUTOS_MAX_ESPERA_AUTOCURA} min — seguindo sem esperar mais.`);
  return false;
}

// Depois que o robô de coleta commitou, traz esse commit pra árvore local
// — mesma ideia do "git reset --hard origin/main" que o boletim.yml já
// faz ANTES de chamar este script (ver o comentário lá); aqui é o mesmo
// reset, só que DEPOIS de um disparo no meio da execução.
function sincronizarComOrigin() {
  const { execSync } = require('child_process');
  try {
    execSync('git fetch origin main', { cwd: RAIZ, stdio: 'pipe' });
    execSync('git reset --hard origin/main', { cwd: RAIZ, stdio: 'pipe' });
    return true;
  } catch (e) {
    console.warn(`[boletim] Não consegui sincronizar com origin/main depois da auto-cura: ${e.message}`);
    return false;
  }
}

// O indices.json é uma lista e cada item traz seu próprio `coletado_em`.
// Na prática são todos iguais (a coleta grava tudo de uma vez), mas pegar
// o mais recente é o critério seguro: se um dia a coleta passar a ser
// parcial, um item atrasado não condena o arquivo inteiro.
function coletaMaisRecente(indices) {
  let maisNova = null;
  for (const item of (indices || [])) {
    const t = Date.parse((item && item.coletado_em) || '');
    if (!Number.isNaN(t) && (maisNova === null || t > maisNova)) maisNova = t;
  }
  return maisNova;
}

function horasDesde(ms) {
  return (Date.now() - ms) / 3600000;
}

function descreverColeta(ms) {
  if (ms === null) return 'sem carimbo de coleta';
  return `${new Date(ms).toISOString()} (${horasDesde(ms).toFixed(1)}h atrás)`;
}

// Busca a cópia que já está publicada no site. Sim, é uma chamada de rede
// num script que se orgulha de não fazer nenhuma — mas não é "mais uma
// API": é o MESMO arquivo, servido pelo próprio site, usado só quando o
// checkout falhou em entregá-lo. A query `?t=` existe porque sem ela o
// CDN pode devolver justamente a cópia velha que estamos tentando evitar.
async function baixarIndicesPublicados() {
  const resp = await fetch(`${URL_INDICES_PUBLICADO}?t=${Date.now()}`, {
    cache: 'no-store',
    headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' },
  });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const dados = await resp.json();
  if (!Array.isArray(dados) || dados.length === 0) {
    throw new Error('resposta vazia ou em formato inesperado');
  }
  return dados;
}

async function carregarIndices() {
  const local = lerJsonSeExistir(path.join(RAIZ, 'indices.json'), []);
  const coletaLocal = coletaMaisRecente(local);

  if (coletaLocal !== null && horasDesde(coletaLocal) <= HORAS_MAX_INDICES) {
    console.log(`[boletim] indices.json do checkout está fresco — coleta de ${descreverColeta(coletaLocal)}.`);
    return local;
  }

  console.warn(`[boletim] ATENÇÃO: o indices.json do checkout está velho — ${descreverColeta(coletaLocal)}.`);
  console.warn(`[boletim] Tentando a cópia publicada em ${URL_INDICES_PUBLICADO} ...`);

  let remoto = null;
  let coletaRemota = null;
  try {
    remoto = await baixarIndicesPublicados();
    coletaRemota = coletaMaisRecente(remoto);
  } catch (e) {
    console.error(`[boletim] Não consegui baixar a cópia publicada (${e.message}).`);
  }

  if (remoto && coletaRemota !== null && horasDesde(coletaRemota) <= HORAS_MAX_INDICES) {
    console.log(`[boletim] Usando a cópia publicada — coleta de ${descreverColeta(coletaRemota)}.`);
    return remoto;
  }

  let autocuraTentada = false;
  if (GITHUB_TOKEN && GITHUB_REPOSITORY) {
    autocuraTentada = true;
    const terminou = await dispararColetaEEsperar();
    if (terminou && sincronizarComOrigin()) {
      const localNovo = lerJsonSeExistir(path.join(RAIZ, 'indices.json'), []);
      const coletaNova = coletaMaisRecente(localNovo);
      if (coletaNova !== null && horasDesde(coletaNova) <= HORAS_MAX_INDICES) {
        console.log(`[boletim] Auto-cura funcionou — coleta de ${descreverColeta(coletaNova)}.`);
        return localNovo;
      }
      console.warn(`[boletim] Mesmo depois da auto-cura, indices.json segue velho — ${descreverColeta(coletaNova)}.`);
    }
  } else {
    console.warn('[boletim] Sem GITHUB_TOKEN/GITHUB_REPOSITORY no ambiente — pulando a tentativa de auto-cura.');
  }

  throw new Error(
    `indices.json desatualizado nas duas fontes${autocuraTentada ? ' (a auto-cura também não resolveu)' : ''} — boletim NÃO gerado, para não publicar números errados.\n` +
    `  checkout : ${descreverColeta(coletaLocal)}\n` +
    `  publicado: ${remoto ? descreverColeta(coletaRemota) : 'indisponível'}\n` +
    `  tolerância: ${HORAS_MAX_INDICES}h.\n` +
    '  Confira se o robô "Atualizar Boletim (Notícias, Índices e Ranking)" (coletar-fiis.yml) está rodando e commitando.'
  );
}

// ---------- Formatação de números ----------
function fmtValorIndicador(item) {
  if (typeof item?.valor !== 'number') return '—';
  const prefixo = item.prefixo === 'pontos' ? '' : (item.prefixo || '');
  const sufixo = item.prefixo === 'pontos' ? ' pts' : '';
  const num = item.valor.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${prefixo}${num}${sufixo}`;
}

function fmtVariacao(item) {
  const variacao = typeof item?.variacao_pct === 'number' ? item.variacao_pct : null;
  if (variacao === null) return { texto: '', classe: '' };
  const seta = variacao >= 0 ? '▲' : '▼';
  const classe = variacao >= 0 ? 'up' : 'down';
  return { texto: ` ${seta} ${Math.abs(variacao).toFixed(2)}%`, classe };
}

// Casa o rótulo do indices.json com os nomes procurados. Por padrão aceita
// prefixo ("DÓLAR" casa com "Dólar (USD/BRL)"), o que é prático — mas
// perigoso quando um rótulo é prefixo de outro. É o caso de "IPCA
// (mensal)" e "IPCA (12 meses)": buscar por "IPCA" devolveria o primeiro
// da lista. Para esses, use exato=true.
function buscarIndicador(indices, ...nomesPossiveis) {
  let exato = false;
  if (typeof nomesPossiveis[nomesPossiveis.length - 1] === 'boolean') {
    exato = nomesPossiveis.pop();
  }
  const alvo = nomesPossiveis.map(n => n.toUpperCase());
  return (indices || []).find(i => {
    const label = (i.label || '').trim().toUpperCase();
    if (exato) return alvo.some(a => label === a);
    return alvo.some(a => label === a || label.startsWith(a + ' ') || label.startsWith(a + '('));
  }) || null;
}

function fmtCompacto(valor) {
  if (typeof valor !== 'number') return '—';
  if (valor >= 1e9) return `${(valor / 1e9).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} bi`;
  if (valor >= 1e6) return `${(valor / 1e6).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`;
  return valor.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
}

// ---------- Montagem dos indicadores principais (grid do topo) ----------
// Alguns itens (Ibovespa, Dólar, Bitcoin...) têm "valor" numérico + uma
// variação do dia. Outros (IPCA, Selic) são taxas — o indices.json guarda
// isso em "valor_pct", sem variação diária (não faz sentido "variar" uma
// taxa anual do dia pro outro). Por isso tratamos os dois casos.
function montarIndicadoresHtml(indices) {
  // Explicações do "?" em cada indicador — só os 6 pedidos têm texto;
  // os demais (Dólar, Euro, Bitcoin, Ethereum, CPI) ficam sem o botão.
  const EXPLICACOES = {
    'Ibovespa': 'Principal índice da bolsa brasileira (B3). Mede a variação média de preço das ações mais negociadas — um "termômetro" do humor do mercado com ações brasileiras.',
    'IFIX': 'Índice de Fundos Imobiliários da B3. Mede a variação média das cotas dos FIIs mais negociados — o equivalente ao Ibovespa, mas para fundos imobiliários.',
    'Selic': 'Sigla de Sistema Especial de Liquidação e de Custódia — o sistema onde o Banco Central e os bancos negociam títulos públicos entre si. A taxa Selic é o custo médio dessas operações e a taxa básica de juros da economia, definida pelo Copom a cada ~45 dias. Baliza o custo do crédito e o rendimento de toda a renda fixa no Brasil.',
    'CDI': 'Taxa dos empréstimos entre bancos de um dia para o outro. Acompanha de perto a Selic e é a referência mais usada em CDB, LCI, LCA e fundos DI — "render 100% do CDI" é o parâmetro clássico.',
    'IPCA (12 meses)': 'Índice oficial de inflação do Brasil (IBGE), acumulado nos últimos 12 meses. É a inflação que o Banco Central mira ao definir a Selic.',
    'IGP-M (mensal)': 'Índice de preços da FGV, variação do mês. Muito usado para reajustar contratos de aluguel e algumas tarifas — por isso é acompanhado de perto por quem aluga ou tem imóvel alugado.',
    'IBC-Br (mensal)': 'Índice de Atividade Econômica do Banco Central — uma espécie de "prévia mensal do PIB", usada pelo mercado para acompanhar a atividade econômica entre uma divulgação trimestral e outra do PIB oficial (IBGE).',
    'Taxa de desemprego (PNAD)': 'Taxa de desocupação do país, medida pela PNAD Contínua (IBGE) num trimestre móvel. É o número que a imprensa chama de "taxa de desemprego" — diferente do CAGED, que mede só o emprego formal (carteira assinada).',
  };

  const definicoes = [
    { chaves: ['IBOVESPA'], label: 'Ibovespa' },
    { chaves: ['IFIX'], label: 'IFIX' },
    { chaves: ['DÓLAR', 'DOLAR', 'USD/BRL'], label: 'Dólar (USD/BRL)' },
    { chaves: ['EURO', 'EUR/BRL'], label: 'Euro (EUR/BRL)' },
    { chaves: ['BITCOIN', 'BTC'], label: 'Bitcoin' },
    { chaves: ['ETHEREUM', 'ETH'], label: 'Ethereum' },
    { chaves: ['SELIC'], label: 'Selic' },
    // Sem exato: 'CDI' não é prefixo de nenhum outro rótulo no
    // indices.json, então o casamento por prefixo já é seguro aqui.
    { chaves: ['CDI'], label: 'CDI' },
    // ATENÇÃO: precisa ser o rótulo COMPLETO. O indices.json tem
    // "IPCA (mensal)" e "IPCA (12 meses)", e buscarIndicador casa por
    // prefixo devolvendo o primeiro — usar só 'IPCA' aqui pegava o
    // mensal e exibia com o rótulo de 12 meses (valor errado).
    { chaves: ['IPCA (12 MESES)'], label: 'IPCA (12 meses)', exato: true },
    { chaves: ['IGP-M (MENSAL)', 'IGP-M'], label: 'IGP-M (mensal)' },
    { chaves: ['IBC-BR (MENSAL)', 'IBC-BR'], label: 'IBC-Br (mensal)' },
    { chaves: ['TAXA DE DESEMPREGO (PNAD)', 'TAXA DE DESEMPREGO'], label: 'Taxa de desemprego (PNAD)' },
  ];

  // Escapa aspas pro texto caber num atributo HTML sem quebrar a tag.
  const escaparAtributo = (t) => String(t).replace(/"/g, '&quot;');

  const botaoInfoHtml = (label) => {
    const texto = EXPLICACOES[label];
    if (!texto) return '';
    // Sem title="": esse atributo dispara o balão NATIVO do navegador,
    // que aparecia ao mesmo tempo que o nosso balão customizado (::after)
    // — dois balões sobrepostos, um branco e um preto, confuso pro
    // leitor. aria-label sozinho já cobre leitor de tela sem esse efeito.
    return ` <button type="button" class="info-btn" data-tip="${escaparAtributo(texto)}" aria-label="O que é ${escaparAtributo(label)}? ${escaparAtributo(texto)}">?</button>`;
  };

  return definicoes.map(({ chaves, label, exato }) => {
    const item = buscarIndicador(indices, ...chaves, Boolean(exato));
    const infoHtml = botaoInfoHtml(label);
    if (!item) return `<div class="indicator"><div class="label">${label}${infoHtml}</div><div class="value">—</div></div>`;

    // Caso 1: item de cotação (tem "valor" numérico) → valor + variação do dia

    if (typeof item.valor === 'number') {
      const valor = fmtValorIndicador(item);
      const variacao = fmtVariacao(item);
      return `<div class="indicator"><div class="label">${label}${infoHtml}</div><div class="value ${variacao.classe}">${valor}${variacao.texto}</div></div>`;
    }

    // Caso 2: item de taxa (IPCA, Selic — só tem "valor_pct") → mostra a taxa em si
    if (typeof item.valor_pct === 'number') {
      const sufixo = (label === 'Selic' || label === 'CDI') ? '% a.a.' : '%';
      return `<div class="indicator"><div class="label">${label}${infoHtml}</div><div class="value">${item.valor_pct.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${sufixo}</div></div>`;
    }

    return `<div class="indicator"><div class="label">${label}${infoHtml}</div><div class="value">—</div></div>`;
  }).join('\n  ');
}

// ---------- Montagem da tabela de FIIs / Ações (a partir do ranking.json) ----------
// Importante: o ranking.json usa os campos reais { ticker, nome, valor, preco }
// — "valor" é a própria métrica do ranking (aqui, o DY em %). Não existe
// P/VP nem P/L nesses dados (o robô de ranking não calcula isso), então
// a coluna "Destaque" usa o nome do ativo, que é o único texto descritivo
// disponível na fonte.

// Linka o ticker de volta pra Consulta Rápida do site — "?ticker=" é o
// mesmo parâmetro que index.html já lê sozinho (window.location.search)
// pra auto-carregar a cotação completa e rolar até o card, sem precisar
// de nenhum suporte novo lá; é o mesmo mecanismo usado nos links de
// compartilhamento da própria Consulta Rápida.
function linkTicker(ticker) {
  if (!ticker) return '—';
  return `<a href="https://viverderenda.dev.br/?ticker=${encodeURIComponent(ticker)}" target="_blank" rel="noopener noreferrer" class="tk-link">${ticker}</a>`;
}

function montarTabelaFiis(ranking) {
  const lista = (ranking?.fiis?.dividend_yield || []).slice(0, 6);
  if (lista.length === 0) {
    return '<tr><td colspan="4" class="rationale">Ranking de FIIs ainda não disponível hoje.</td></tr>';
  }
  return lista.map(f => `
  <tr>
    <td class="name">${linkTicker(f.ticker)}</td>
    <td>${typeof f.valor === 'number' ? f.valor.toFixed(2) + '%' : '—'}</td>
    <td>${typeof f.preco === 'number' ? 'R$ ' + f.preco.toFixed(2) : '—'}</td>
    <td class="rationale">${f.nome || '—'}</td>
  </tr>`).join('');
}

function montarTabelaAcoes(ranking) {
  const lista = (ranking?.acoes?.dividend_yield || []).slice(0, 6);
  if (lista.length === 0) {
    return '<tr><td colspan="4" class="rationale">Ranking de ações ainda não disponível hoje.</td></tr>';
  }
  return lista.map(a => `
  <tr>
    <td class="name">${linkTicker(a.ticker)}</td>
    <td>${typeof a.valor === 'number' ? a.valor.toFixed(2) + '%' : '—'}</td>
    <td>${typeof a.preco === 'number' ? 'R$ ' + a.preco.toFixed(2) : '—'}</td>
    <td class="rationale">${a.nome || '—'}</td>
  </tr>`).join('');
}

// ---------- Montagem das notícias (top 3, vindas do noticias.json) ----------
// Campos reais do noticias.json: { titulo, link, fonte, imagem } — não
// existe um campo de resumo/descrição na fonte, por isso mostramos só a
// fonte da notícia como texto de apoio. O título agora é um link clicável
// pra matéria original, quando o campo "link" existe.
// Miniatura da notícia. Só entra se a URL for absoluta http(s) — links
// relativos vindos de RSS quebrariam, já que o boletim é servido de outro
// domínio. Se a imagem falhar no carregamento (link expirado, hotlink
// bloqueado), o onerror remove o elemento e o texto ocupa o espaço todo,
// em vez de deixar um ícone de imagem quebrada no boletim.
function montarMiniaturaHtml(url, alt, classe) {
  if (typeof url !== 'string') return '';
  const limpa = url.trim();
  if (!/^https?:\/\//i.test(limpa)) return '';
  const seguro = limpa.replace(/"/g, '&quot;');
  const altSeguro = String(alt || 'Imagem da notícia').replace(/"/g, '&quot;');
  return `<img src="${seguro}" alt="${altSeguro}" class="${classe}" loading="lazy" `
    + `referrerpolicy="no-referrer" onerror="this.remove()">`;
}

function montarNoticiasHtml(noticias) {
  const lista = Array.isArray(noticias) ? noticias.slice(0, 3) : [];
  if (lista.length === 0) {
    return '<div class="news-item"><div class="n-title">Sem notícias disponíveis hoje</div></div>';
  }
  return lista.map((n, i) => {
    const titulo = n.titulo || 'Sem título';
    const tituloHtml = n.link
      ? `<a href="${n.link}" target="_blank" rel="noopener noreferrer" class="n-link">${i + 1}. ${titulo}</a>`
      : `${i + 1}. ${titulo}`;
    const thumb = montarMiniaturaHtml(n.imagem, titulo, 'n-thumb');
    return `
<div class="news-item${thumb ? ' com-thumb' : ''}">
  ${thumb}
  <div class="n-conteudo">
    <div class="n-title">${tituloHtml}</div>
    ${n.fonte ? `<div class="n-body">Fonte: ${n.fonte}</div>` : ''}
  </div>
</div>`;
  }).join('\n');
}

// ---------- Bloco editorial (Destaques da Bolsa + Alerta de Risco) ----------
// Usa boletim-editorial.json se existir; senão gera um fallback automático
// a partir do grupo "destaques" do noticias.json (Investing.com: FIIs +
// Ações + Economia — já vem pronto, sem precisar recortar aqui).
function carregarEditorial(noticiasDestaques) {
  const editorial = lerJsonSeExistir(path.join(RAIZ, 'boletim-editorial.json'), null);
  if (editorial && (editorial.destaques || editorial.alerta)) {
    return {
      destaques: editorial.destaques || [],
      alerta: editorial.alerta || 'Sem observações de risco cadastradas para hoje.',
    };
  }

  const destaquesFallback = (Array.isArray(noticiasDestaques) ? noticiasDestaques.slice(0, 4) : [])
    .map(n => ({ titulo: n.titulo, obs: n.fonte || '', link: n.link || null, imagem: n.imagem || null }));

  return {
    destaques: destaquesFallback,
    alerta: 'Este é um alerta padrão: mercados financeiros envolvem risco de perda. Diversifique, avalie seu perfil de investidor e evite posições alavancadas sem gestão de risco adequada. Acompanhe o calendário do Copom e os resultados corporativos da temporada para eventos que podem gerar volatilidade.',
  };
}

function montarDestaquesHtml(destaques) {
  if (!destaques || destaques.length === 0) {
    return '<div class="mover-row"><span class="tk">Sem destaques cadastrados hoje</span></div>';
  }
  return destaques.map(d => {
    const tituloHtml = d.link
      ? `<a href="${d.link}" target="_blank" rel="noopener noreferrer" class="tk-link">${d.titulo}</a>`
      : d.titulo;
    const thumb = montarMiniaturaHtml(d.imagem, d.titulo, 'tk-thumb');
    return `<div class="mover-row${thumb ? ' com-thumb' : ''}">${thumb}`
      + `<span class="tk">${tituloHtml}</span>`
      + `${d.obs ? `<span class="pct">${d.obs}</span>` : ''}</div>`;
  }).join('\n  ');
}

// ---------- Template do boletim (mesmo layout do original) ----------
function montarHtml({ dataExtenso, dataArquivo, indicadoresHtml, graficoMensalHtml, destaquesHtml, tabelaFiisHtml, tabelaAcoesHtml, noticiasHtml, alertaTexto }) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Boletim de Mercado | Dividendos Viver de Renda</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Fraunces:wght@600;700&family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  /* Paleta igual à do site (Dividendos | Viver de Renda) */
  :root{
    --bg:#0b1220; --card:#101b2e; --card-border:rgba(255,255,255,0.08);
    --gold:#31c3ff; --gold-soft:#31c3ff; --green:#7cff92; --red:#ff5c5c;
    --text:#e8eefc; --muted:#a9b6d3;
  }
  body.light{
    --bg:#eef2f9; --card:#ffffff; --card-border:rgba(15,30,60,0.1);
    --gold:#0f8fce; --gold-soft:#0f8fce; --green:#0e9e46; --red:#d64545;
    --text:#16223b; --muted:#5b6b8c;
  }
  body{transition:background 0.2s ease, color 0.2s ease;}
  .theme-toggle{position:absolute;top:20px;right:20px;background:var(--card);border:1px solid var(--card-border);border-radius:50%;width:38px;height:38px;display:flex;align-items:center;justify-content:center;font-size:18px;cursor:pointer;user-select:none;}
  .voltar-site-barra{
    position:sticky;top:0;z-index:50;
    background:var(--bg);border-bottom:1px solid var(--card-border);
    padding:10px 0;margin:0 0 20px;
  }
  .voltar-site{display:inline-flex;align-items:center;gap:5px;color:var(--muted);font-size:12px;text-decoration:none;font-family:'Inter',sans-serif;}
  .voltar-site:hover{color:var(--gold-soft);}
  .voltar-site svg{width:14px;height:14px;flex-shrink:0;}
  *{box-sizing:border-box;margin:0;padding:0;}
  body{background:var(--bg);color:var(--text);font-family:'Inter',sans-serif;padding:0 0 40px;}
  .wrap{max-width:640px;margin:0 auto;padding:24px 18px;}
  header{text-align:center;margin-bottom:28px;position:relative;}
  header .brand{font-family:'Fraunces',serif;font-weight:700;font-size:22px;color:var(--gold-soft);letter-spacing:0.5px;}
  header .sub{color:var(--muted);font-size:13px;margin-top:4px;font-family:'IBM Plex Mono',monospace;}
  h2.section{font-family:'Fraunces',serif;font-weight:600;font-size:17px;color:var(--gold-soft);margin:30px 0 12px;padding-bottom:8px;border-bottom:1px solid var(--card-border);}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;}
  .indicator{background:var(--card);border:1px solid var(--card-border);border-radius:10px;padding:12px 14px;}
  .indicator .label{font-size:11.5px;color:var(--muted);text-transform:uppercase;letter-spacing:0.4px;display:flex;align-items:center;gap:5px;}
  .indicator .value{font-family:'IBM Plex Mono',monospace;font-size:16px;font-weight:500;margin-top:4px;}
  .up{color:var(--green);} .down{color:var(--red);}
  /* "?" de explicação nos indicadores. Aberto/fechado por clique (via
     JS inline abaixo) — assim funciona em toque de celular, não só hover
     de mouse. title="" fica como reforço de acessibilidade (leitor de
     tela e navegadores que não rodam o JS por algum motivo). */
  .info-btn{
    display:inline-flex;align-items:center;justify-content:center;
    width:14px;height:14px;border-radius:50%;border:1px solid var(--muted);
    color:var(--muted);font-size:9.5px;line-height:1;font-family:'Inter',sans-serif;
    text-transform:none;letter-spacing:normal;cursor:pointer;background:transparent;
    flex-shrink:0;padding:0;
  }
  .info-btn:hover,.info-btn:focus-visible{border-color:var(--gold-soft);color:var(--gold-soft);}
  .info-btn:hover::after,.info-btn.aberto::after{
    content:attr(data-tip);
    position:absolute;z-index:20;top:100%;left:0;margin-top:6px;
    width:max-content;max-width:230px;
    /* Cores FIXAS, não var(--text)/var(--card-border): o balão é sempre
       escuro nos dois temas. No modo claro, --text vira azul-marinho
       escuro (pensado pra fundo claro) — usá-lo aqui deixava texto
       escuro sobre fundo escuro, ilegível. */
    background:#0e0e0e;border:1px solid rgba(255,255,255,0.14);border-radius:8px;
    padding:9px 11px;font-size:11.5px;line-height:1.5;color:#f1f3f8;
    font-family:'Inter',sans-serif;font-weight:400;text-transform:none;letter-spacing:normal;
    box-shadow:0 8px 24px rgba(0,0,0,0.4);white-space:normal;
  }
  .indicator{position:relative;}
  /* Nos cards da coluna DIREITA da grade (2 colunas), abrir o balão
     alinhado à esquerda do botão empurra o texto pra fora da tela em
     viewports estreitos. Nesses, abre alinhado à direita do botão
     (cresce pra esquerda) em vez de vazar. */
  .grid .indicator:nth-child(even) .info-btn:hover::after,
  .grid .indicator:nth-child(even) .info-btn.aberto::after{
    left:auto;right:0;
  }
  table{width:100%;border-collapse:collapse;font-size:13px;}
  th{text-align:left;color:var(--muted);font-weight:500;font-size:11px;text-transform:uppercase;padding:6px 4px;border-bottom:1px solid var(--card-border);}
  td{padding:8px 4px;border-bottom:1px solid #1c1c1c;font-family:'IBM Plex Mono',monospace;font-size:12.5px;}
  td.name{font-family:'Inter',sans-serif;font-weight:600;color:var(--text);}
  .rationale{font-family:'Inter',sans-serif;font-size:11px;color:var(--muted);}
  .movers{display:flex;flex-direction:column;gap:6px;}
  .mover-row{display:flex;justify-content:space-between;align-items:center;background:var(--card);border:1px solid var(--card-border);border-radius:8px;padding:9px 12px;}
  .mover-row .tk{font-weight:600;font-size:13px;}
  .mover-row .pct{font-family:'IBM Plex Mono',monospace;font-size:13px;}
  /* Miniaturas. A regra .com-thumb só entra quando existe imagem, então
     linhas sem foto continuam com o layout original, sem buraco. O "tk"
     vira flex:1 para o título ocupar o espaço restante e a fonte ficar
     encostada à direita, como já era. */
  .mover-row.com-thumb{gap:10px;}
  .mover-row.com-thumb .tk{flex:1;min-width:0;}
  .tk-thumb{width:44px;height:44px;flex-shrink:0;border-radius:6px;object-fit:cover;
    background:var(--card-border);display:block;}
  .news-item{background:var(--card);border:1px solid var(--card-border);border-radius:10px;padding:12px 14px;margin-bottom:10px;}
  .news-item.com-thumb{display:flex;gap:12px;align-items:flex-start;}
  .news-item.com-thumb .n-conteudo{flex:1;min-width:0;}
  .n-thumb{width:64px;height:64px;flex-shrink:0;border-radius:8px;object-fit:cover;
    background:var(--card-border);display:block;}
  .news-item .n-title{font-weight:600;font-size:13.5px;margin-bottom:4px;}
  .n-title a.n-link, .tk a.tk-link, td.name a.tk-link { color: var(--text); text-decoration: none; border-bottom: 1px dashed var(--gold); }
  .n-title a.n-link:hover, .tk a.tk-link:hover, td.name a.tk-link:hover { color: var(--gold-soft); border-bottom-style: solid; }
  .news-item .n-body{font-size:12.5px;color:var(--muted);line-height:1.5;}
  .alert{margin-top:30px;background:linear-gradient(135deg,#0f2438,#0a1a2b);border:1px solid var(--gold);border-radius:12px;padding:16px;font-size:12.5px;color:var(--gold-soft);line-height:1.6;}
  .grupo-whatsapp-card{
    display:flex;align-items:center;gap:12px;margin-top:12px;
    background:var(--card);border:1px solid var(--card-border);border-radius:12px;
    padding:10px 14px;text-decoration:none;
  }
  .grupo-whatsapp-card img{border-radius:6px;background:#fff;padding:3px;flex-shrink:0;}
  .grupo-whatsapp-card span{display:flex;flex-direction:column;gap:2px;}
  .grupo-whatsapp-card strong{color:var(--text);font-size:13.5px;}
  .grupo-whatsapp-card small{color:var(--muted);font-size:11.5px;line-height:1.4;}
  .alert b{color:var(--gold-soft);}
  footer{text-align:center;margin-top:32px;color:var(--muted);font-size:11px;font-family:'IBM Plex Mono',monospace;}
</style>
</head>
<body>
<div class="wrap">

<div class="voltar-site-barra">
  <a class="voltar-site" href="https://viverderenda.dev.br/">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"></path><path d="m12 19-7-7 7-7"></path></svg>
    Voltar ao site
  </a>
</div>

<header>
  <div class="theme-toggle" id="themeToggle" onclick="toggleTheme()">🌙</div>
  <div class="brand">DIVIDENDOS | VIVER DE RENDA</div>
  <div class="sub">Boletim de Mercado · ${dataExtenso}</div>
</header>

<h2 class="section">Indicadores Principais</h2>

<a href="https://chat.whatsapp.com/GDq8JlzWgwHJAspiVDcwSZ" target="_blank" rel="noopener noreferrer" class="grupo-whatsapp-card">
  <img src="https://api.qrserver.com/v1/create-qr-code/?size=90x90&data=https%3A%2F%2Fchat.whatsapp.com%2FGDq8JlzWgwHJAspiVDcwSZ" alt="QR Code do grupo do WhatsApp" width="70" height="70" />
  <span>
    <strong>Entre no grupo do WhatsApp</strong>
    <small>Dividendos | Viver de Renda — aponte a câmera ou toque aqui</small>
  </span>
</a>

<div class="grid">
  ${indicadoresHtml}
</div>

${graficoMensalHtml}

<h2 class="section">Destaques da Bolsa</h2>
<div class="movers">
  ${destaquesHtml}
</div>

<h2 class="section">FIIs - Maiores Dividend Yield</h2>
<table>
  <tr><th>Ticker</th><th>DY (12m)</th><th>Preço</th><th>Nome</th></tr>
  ${tabelaFiisHtml}
</table>

<h2 class="section">Ações - Maiores Dividend Yield</h2>
<table>
  <tr><th>Ticker</th><th>DY (TTM)</th><th>Preço</th><th>Nome</th></tr>
  ${tabelaAcoesHtml}
</table>

<h2 class="section">Top 3 Notícias</h2>
${noticiasHtml}

<div class="alert">
  ⚠ <b>Alerta de Risco:</b> ${alertaTexto}
</div>

<footer>
  Fonte: HG Brasil · Fontes públicas de mercado — dados sujeitos a variação intradiária.<br>
  Este boletim tem caráter meramente informativo e não constitui recomendação de compra ou venda de ativos.<br>
  Dividendos | Viver de Renda — suporte@viverderenda.dev.br
</footer>

</div>
<script>
  function toggleTheme(){
    const body = document.body;
    const btn = document.getElementById('themeToggle');
    body.classList.toggle('light');
    btn.textContent = body.classList.contains('light') ? '☀️' : '🌙';
  }

  // Toque no "?" abre a explicação (o :hover do CSS já cobre mouse; isso
  // cobre celular, onde não existe hover). Toque fora, ou Esc, fecha.
  document.addEventListener('click', function (e) {
    const botao = e.target.closest('.info-btn');
    const jaAberto = document.querySelector('.info-btn.aberto');
    if (jaAberto && jaAberto !== botao) jaAberto.classList.remove('aberto');
    if (botao) { e.stopPropagation(); botao.classList.toggle('aberto'); }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      const aberto = document.querySelector('.info-btn.aberto');
      if (aberto) aberto.classList.remove('aberto');
    }
  });
</script>
</body>
</html>
`;
}

// ---------- Notificação por e-mail (opt-in) ----------
// Depois de gerar o boletim, avisa por e-mail quem marcou "quero receber"
// no site (tabela assinantes_boletim, opt-in — ver
// sql/criar-tabela-assinantes-boletim.sql). Usa as MESMAS credenciais já
// configuradas nos Secrets do robô Python pros Alertas de Preço
// (SUPABASE_SERVICE_ROLE_KEY e RESEND_API_KEY) — não precisa configurar
// nada novo. Se essas variáveis não estiverem definidas, essa etapa é
// pulada silenciosamente, sem quebrar a geração do boletim.
const SUPABASE_URL = 'https://mzknjnupizprfatfmxqg.supabase.co';
const REMETENTE_BOLETIM = 'Dividendos | Viver de Renda <boletim@mail.viverderenda.dev.br>';

// Resumo curto (só os índices mais relevantes) pro corpo do e-mail — não
// é o boletim inteiro, só um gancho pra pessoa clicar e ver o resto.
function montarResumoIndicesEmail(indices) {
  const definicoesResumo = [
    { chaves: ['IBOVESPA'], label: 'Ibovespa' },
    { chaves: ['SELIC'], label: 'Selic' },
    { chaves: ['DÓLAR', 'DOLAR', 'USD/BRL'], label: 'Dólar' },
    { chaves: ['IFIX'], label: 'IFIX' },
  ];
  const linhas = definicoesResumo.map(({ chaves, label }) => {
    const item = buscarIndicador(indices, ...chaves);
    if (!item) return null;
    if (typeof item.valor === 'number') {
      const variacao = fmtVariacao(item);
      return `<tr><td style="padding:4px 12px 4px 0;color:#666;">${label}</td><td style="padding:4px 0;font-weight:700;">${fmtValorIndicador(item)}<span style="color:${variacao.classe === 'up' ? '#1a9c4d' : '#c0392b'};"> ${variacao.texto}</span></td></tr>`;
    }
    if (typeof item.valor_pct === 'number') {
      const sufixo = (label === 'Selic' || label === 'CDI') ? '% a.a.' : '%';
      return `<tr><td style="padding:4px 12px 4px 0;color:#666;">${label}</td><td style="padding:4px 0;font-weight:700;">${item.valor_pct.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${sufixo}</td></tr>`;
    }
    return null;
  }).filter(Boolean);
  return linhas.length > 0
    ? `<table style="border-collapse:collapse;">${linhas.join('')}</table>`
    : '<p>Confira os índices completos no link abaixo.</p>';
}

// Busca todos os assinantes ativos via a view assinantes_boletim_com_email
// (usa a service_role key, que ignora RLS de propósito — é um script de
// backend confiável, não o navegador de ninguém).
async function buscarAssinantesBoletim(serviceRoleKey) {
  const url = `${SUPABASE_URL}/rest/v1/assinantes_boletim_com_email?select=email`;
  const resp = await fetch(url, {
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
    },
  });
  if (!resp.ok) throw new Error(`Supabase respondeu ${resp.status} ao buscar assinantes`);
  const linhas = await resp.json();
  return linhas.map(l => l.email).filter(Boolean);
}

async function enviarEmailBoletim(resendKey, destinatario, dataExtenso, resumoHtml, urlBoletim) {
  const corpoHtml = `
    <h2>Boletim de Mercado — ${dataExtenso}</h2>
    <p>Resumo de hoje:</p>
    ${resumoHtml}
    <p style="margin-top:20px;">
      <a href="${urlBoletim}" style="background:#1a73e8;color:#fff;padding:10px 20px;border-radius:8px;text-decoration:none;display:inline-block;">Ver boletim completo</a>
    </p>
    <p style="margin-top:24px;font-size:12px;color:#888;">
      Você recebeu este e-mail porque marcou "Quero receber o Boletim de Mercado por e-mail" na sua conta em
      <a href="https://viverderenda.dev.br/">viverderenda.dev.br</a>.
      Pra parar de receber, entre na sua conta (botão "Entrar" no topo do site) e desmarque essa opção.
    </p>`;

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${resendKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: REMETENTE_BOLETIM,
      to: [destinatario],
      subject: `Boletim de Mercado — ${dataExtenso}`,
      html: corpoHtml,
    }),
  });
  if (!resp.ok) {
    const corpoErro = await resp.text().catch(() => '');
    throw new Error(`Resend respondeu ${resp.status}: ${corpoErro}`);
  }
}

async function notificarAssinantes({ dataExtenso, nomeArquivo, indices }) {
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const resendKey = (process.env.RESEND_API_KEY || '').trim();

  if (!serviceRoleKey || !resendKey) {
    console.log('[boletim] Notificação por e-mail pulada (SUPABASE_SERVICE_ROLE_KEY e/ou RESEND_API_KEY não configurados nos Secrets).');
    return;
  }

  let emails;
  try {
    emails = await buscarAssinantesBoletim(serviceRoleKey);
  } catch (e) {
    console.warn(`[boletim] Aviso: falha ao buscar assinantes do boletim: ${e.message}`);
    return;
  }

  if (emails.length === 0) {
    console.log('[boletim] Nenhum assinante do boletim por e-mail no momento.');
    return;
  }

  const resumoHtml = montarResumoIndicesEmail(indices);
  const urlBoletim = `https://viverderenda.dev.br/boletins/${nomeArquivo}`;

  let enviados = 0;
  for (const email of emails) {
    try {
      await enviarEmailBoletim(resendKey, email, dataExtenso, resumoHtml, urlBoletim);
      enviados++;
    } catch (e) {
      console.warn(`[boletim] Aviso: falha ao enviar e-mail do boletim para ${email}: ${e.message}`);
    }
  }
  console.log(`[boletim] E-mail enviado para ${enviados}/${emails.length} assinante(s).`);
}

// ---------- Retenção: apaga boletins com mais de 7 dias ----------
// Reconciliação (parte 2): o caminho inverso do de cima — se um arquivo
// foi apagado manualmente da pasta (ex: durante um teste), a entrada dele
// continuava presa no index.json para sempre, e o site continuava
// mostrando um boletim que não existe mais. Aqui removemos do índice
// qualquer entrada cujo arquivo .html não exista de fato na pasta.
function removerEntradasSemArquivo(indiceAtual) {
  const mantidos = indiceAtual.filter(entrada => {
    const existe = fs.existsSync(path.join(PASTA_BOLETINS, entrada.arquivo));
    if (!existe) console.log(`[boletim] Removido do índice (arquivo não existe mais na pasta): ${entrada.arquivo}`);
    return existe;
  });
  return mantidos;
}

function limparBoletinsAntigos(indiceAtual, hojeMs) {
  const limiteMs = DIAS_RETENCAO * 24 * 60 * 60 * 1000;
  const mantidos = [];

  for (const entrada of indiceAtual) {
    const idadeMs = hojeMs - new Date(entrada.dataIso).getTime();
    if (idadeMs > limiteMs) {
      const caminhoArquivo = path.join(PASTA_BOLETINS, entrada.arquivo);
      if (fs.existsSync(caminhoArquivo)) {
        fs.unlinkSync(caminhoArquivo);
        console.log(`[boletim] Removido (mais de ${DIAS_RETENCAO} dias): ${entrada.arquivo}`);
      }
    } else {
      mantidos.push(entrada);
    }
  }
  return mantidos;
}

// Reconciliação: o site só enxerga os boletins que estão listados no
// index.json (ele não lê a pasta diretamente). Se algum arquivo
// "Boletim_de_Mercado_DD-MM-AAAA.html" for colocado manualmente na pasta
// (ex: para teste) sem passar pelo script, ele fica "invisível" pro site.
// Esta função varre a pasta e adiciona ao índice qualquer arquivo válido
// que ainda não esteja lá, usando a própria data no nome do arquivo.
function reconciliarComPasta(indiceAtual) {
  const regex = /^Boletim_de_Mercado_(\d{2})-(\d{2})-(\d{4})\.html$/;
  const arquivosNaPasta = fs.readdirSync(PASTA_BOLETINS).filter(f => regex.test(f));
  const jaNoIndice = new Set(indiceAtual.map(e => e.arquivo));

  for (const arquivo of arquivosNaPasta) {
    if (jaNoIndice.has(arquivo)) continue;

    const [, dd, mm, yyyy] = arquivo.match(regex);
    // Meio-dia UTC-3 (meio-dia de Brasília) evita qualquer problema de
    // fuso horário na hora de calcular a idade do arquivo depois.
    const dataIso = new Date(`${yyyy}-${mm}-${dd}T12:00:00-03:00`).toISOString();

    indiceAtual.push({
      arquivo,
      dataIso,
      dataExibicao: `${dd}-${mm}-${yyyy}`,
      labelDia: formatarDataExtenso(new Date(`${yyyy}-${mm}-${dd}T12:00:00-03:00`)),
    });
    console.log(`[boletim] Reconciliado (achado na pasta, adicionado ao índice): ${arquivo}`);
  }

  return indiceAtual;
}

// ---------- Execução principal ----------
// Páginas estáticas de ferramentas com URL própria (fora do modal da
// home) — adicione aqui sempre que criar uma nova, pra entrar no
// sitemap.xml automaticamente na próxima execução do robô.
const PAGINAS_FERRAMENTAS = [
  { arquivo: 'financiamento-imobiliario.html', prioridade: '0.9' },
  { arquivo: 'calculadora-renda-fixa.html', prioridade: '0.9' },
  { arquivo: 'calculadora-juros-compostos.html', prioridade: '0.9' },
];

// Gera sitemap.xml na raiz do site: a home + páginas de ferramentas +
// todo boletim ainda ativo no índice (indiceAtual já vem sem os que
// passaram dos 7 dias de retenção, pela limparBoletinsAntigos que roda
// antes desta função ser chamada). Sempre reescrito do zero — não
// precisa de manutenção manual nem corre risco de listar um boletim que
// já foi apagado.
function gerarSitemap(indiceAtual) {
  const hojeIso = new Date().toISOString().slice(0, 10);
  const urls = [
    { loc: 'https://viverderenda.dev.br/', lastmod: hojeIso, changefreq: 'daily', priority: '1.0' },
    ...PAGINAS_FERRAMENTAS.map(p => ({
      loc: `https://viverderenda.dev.br/${p.arquivo}`,
      lastmod: hojeIso, // sem data de "última mudança real" rastreada — usa a data da execução
      changefreq: 'monthly',
      priority: p.prioridade,
    })),
    ...indiceAtual.map(e => ({
      loc: `https://viverderenda.dev.br/boletins/${e.arquivo}`,
      lastmod: (e.dataIso || hojeIso).slice(0, 10),
      changefreq: 'never', // boletim de um dia específico não muda depois de publicado
      priority: '0.5',
    })),
  ];

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${u.lastmod}</lastmod>
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`).join('\n')}
</urlset>
`;

  fs.writeFileSync(path.join(RAIZ, 'sitemap.xml'), xml, 'utf-8');
  console.log(`[boletim] sitemap.xml atualizado (${urls.length} URL(s): home + ${PAGINAS_FERRAMENTAS.length} ferramenta(s) + ${indiceAtual.length} boletim(ns)).`);
}

// ---------- Histórico de indicadores + média mensal ----------
// Guarda um "retrato" numérico dos indicadores principais todo dia,
// separado do ciclo de vida dos boletins HTML (que são apagados depois
// de DIAS_RETENCAO) — assim a série histórica pra calcular médias
// mensais não fica refém de quanto tempo os HTMLs ficam publicados.
const CAMINHO_HISTORICO_INDICADORES = path.join(PASTA_BOLETINS, 'indicadores-historico.json');
const CAMINHO_MEDIAS_MENSAIS = path.join(PASTA_BOLETINS, 'medias-mensais.json');

// Mesmo conjunto de indicadores mostrado no grid do boletim
// (montarIndicadoresHtml) — chave técnica (pro JSON) + como buscar no
// indices.json + se é uma taxa (valor_pct) ou cotação (valor).
const INDICADORES_RASTREADOS = [
  { chave: 'ibovespa', chaves: ['IBOVESPA'] },
  { chave: 'ifix', chaves: ['IFIX'] },
  { chave: 'dolar', chaves: ['DÓLAR', 'DOLAR', 'USD/BRL'] },
  { chave: 'euro', chaves: ['EURO', 'EUR/BRL'] },
  { chave: 'bitcoin', chaves: ['BITCOIN', 'BTC'] },
  { chave: 'ethereum', chaves: ['ETHEREUM', 'ETH'] },
  { chave: 'selic', chaves: ['SELIC'] },
  { chave: 'cdi', chaves: ['CDI'] },
  { chave: 'ipca_12m', chaves: ['IPCA (12 MESES)'], exato: true },
  { chave: 'igpm_mensal', chaves: ['IGP-M (MENSAL)', 'IGP-M'] },
  { chave: 'desemprego_pnad', chaves: ['TAXA DE DESEMPREGO (PNAD)', 'TAXA DE DESEMPREGO'] },
];

function extrairSnapshotIndicadores(indices) {
  const snapshot = {};
  for (const { chave, chaves, exato } of INDICADORES_RASTREADOS) {
    const item = buscarIndicador(indices, ...chaves, Boolean(exato));
    if (!item) continue;
    if (typeof item.valor === 'number') snapshot[chave] = item.valor;
    else if (typeof item.valor_pct === 'number') snapshot[chave] = item.valor_pct;
  }
  return snapshot;
}

// Acrescenta (ou substitui, se já rodou hoje) o retrato do dia no
// histórico. Retorna o histórico atualizado, pra gerarMediaMensalSeAplicavel
// já usar sem precisar reler o arquivo do disco.
function atualizarHistoricoIndicadores(snapshot, agora) {
  const dataIso = agora.toISOString().slice(0, 10); // AAAA-MM-DD
  let historico = lerJsonSeExistir(CAMINHO_HISTORICO_INDICADORES, []);
  historico = historico.filter(e => e.data !== dataIso); // evita duplicar se rodar 2x no dia
  historico.push({ data: dataIso, ...snapshot });
  historico.sort((a, b) => a.data.localeCompare(b.data));
  fs.writeFileSync(CAMINHO_HISTORICO_INDICADORES, JSON.stringify(historico, null, 2), 'utf-8');
  console.log(`[boletim] Histórico de indicadores atualizado (${historico.length} dia(s) registrados no total).`);
  return historico;
}

const NOMES_MES_PT = [
  'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro',
];

// No primeiro dia do mês, calcula a média de cada indicador com base
// nos dias do mês ANTERIOR presentes no histórico, e acrescenta ao
// medias-mensais.json (nunca sobrescreve meses já calculados). Se o mês
// anterior não tiver nenhum dia no histórico ainda (ex: a própria
// primeira vez que esse recurso roda), não gera nada — sem inventar
// médias com zero dado.
function gerarMediaMensalSeAplicavel(agora, historico) {
  if (agora.getDate() !== 1) return; // só roda no dia 1 do mês

  const mesAnterior = new Date(agora.getFullYear(), agora.getMonth() - 1, 1);
  const anoMes = `${mesAnterior.getFullYear()}-${String(mesAnterior.getMonth() + 1).padStart(2, '0')}`;

  let medias = lerJsonSeExistir(CAMINHO_MEDIAS_MENSAIS, []);
  if (medias.some(m => m.mes === anoMes)) return; // já calculado antes, não repete

  const diasDoMes = historico.filter(e => e.data.startsWith(anoMes));
  if (diasDoMes.length === 0) {
    console.log(`[boletim] Sem dias registrados de ${anoMes} no histórico — pulando média mensal (normal na primeira vez que esse recurso roda).`);
    return;
  }

  const somaPorIndicador = {};
  const contagemPorIndicador = {};
  for (const dia of diasDoMes) {
    for (const { chave } of INDICADORES_RASTREADOS) {
      if (typeof dia[chave] !== 'number') continue;
      somaPorIndicador[chave] = (somaPorIndicador[chave] || 0) + dia[chave];
      contagemPorIndicador[chave] = (contagemPorIndicador[chave] || 0) + 1;
    }
  }
  const mediasIndicadores = {};
  for (const chave of Object.keys(somaPorIndicador)) {
    mediasIndicadores[chave] = somaPorIndicador[chave] / contagemPorIndicador[chave];
  }

  medias.push({
    mes: anoMes,
    label: `${NOMES_MES_PT[mesAnterior.getMonth()]} de ${mesAnterior.getFullYear()}`,
    dias_considerados: diasDoMes.length,
    // Se o mês tiver menos de ~20 dias úteis no histórico, é porque esse
    // recurso começou no meio do mês (ex: nosso primeiro mês, agosto/2026,
    // só a partir do dia 22) — marca como parcial, pro site poder avisar
    // que essa média não representa o mês inteiro.
    parcial: diasDoMes.length < 20,
    medias: mediasIndicadores,
    gerado_em: agora.toISOString(),
  });
  medias.sort((a, b) => a.mes.localeCompare(b.mes));

  fs.writeFileSync(CAMINHO_MEDIAS_MENSAIS, JSON.stringify(medias, null, 2), 'utf-8');
  console.log(`[boletim] Média mensal de ${anoMes} calculada e salva (${diasDoMes.length} dia(s) considerados).`);
}

// ---------- Gráfico de médias mensais (SVG, sem depender de nenhuma
// biblioteca externa — o boletim é um HTML estático, compartilhado por
// WhatsApp, então precisa renderizar sozinho, sem esperar nada carregar
// de fora) ----------

// Barras horizontais — usado pras TAXAS (Selic, CDI, IPCA, IGP-M), que
// já vêm todas em %, então cabe comparar lado a lado na mesma escala.
function gerarGraficoBarrasSVG(itens) {
  const largura = 560, alturaLinha = 34, margemEsq = 130, margemDir = 70, topo = 10;
  const altura = topo * 2 + itens.length * alturaLinha;
  const maiorValor = Math.max(...itens.map(i => i.valor), 0.01);
  const larguraBarraMax = largura - margemEsq - margemDir;

  const barras = itens.map((item, i) => {
    const y = topo + i * alturaLinha;
    const larguraBarra = Math.max((item.valor / maiorValor) * larguraBarraMax, 2);
    return `
      <text x="${margemEsq - 10}" y="${y + alturaLinha / 2 + 4}" text-anchor="end" font-size="12" fill="var(--muted)" font-family="Inter,sans-serif">${item.label}</text>
      <rect x="${margemEsq}" y="${y + 6}" width="${larguraBarra}" height="${alturaLinha - 14}" rx="4" fill="var(--gold-soft)" opacity="0.85" />
      <text x="${margemEsq + larguraBarra + 8}" y="${y + alturaLinha / 2 + 4}" font-size="12" font-weight="600" fill="var(--text)" font-family="'IBM Plex Mono',monospace">${item.valor.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${item.sufixo || '%'}</text>
    `;
  }).join('');

  return `<svg viewBox="0 0 ${largura} ${altura}" width="100%" style="max-width:${largura}px; display:block; margin:0 auto;">${barras}</svg>`;
}

// Linha com pontos — usado pra cada indicador de COTAÇÃO (Ibovespa,
// Dólar, etc), mostrando a evolução da média mensal ao longo dos meses
// já acumulados. Com só 1-2 meses de histórico ainda fica só um ponto
// ou dois — vai enriquecendo sozinho com o tempo.
function gerarGraficoLinhaSVG(pontos, opcoes = {}) {
  const { prefixo = '', sufixo = '', casasDecimais = 2 } = opcoes;
  // topo:26 — dá espaço pro rótulo de valor do último ponto quando ele
  // é o maior da série (antes com topo:14 o texto nascia acima do
  // viewBox e saía cortado, ver print de 01/10/2026).
  const largura = 260, altura = 120, margem = { topo: 26, baixo: 26, esq: 8, dir: 8 };
  const areaLargura = largura - margem.esq - margem.dir;
  const areaAltura = altura - margem.topo - margem.baixo;

  if (pontos.length === 1) {
    // Só 1 mês de histórico ainda — não dá pra desenhar uma linha (precisa
    // de 2+ pontos). Em vez do ponto solto com o SVG de altura cheia (que
    // sobrava um monte de espaço vazio em cima/embaixo), mostra só o
    // valor num cartãozinho compacto, igual aos indicadores do topo.
    const p = pontos[0];
    const alturaCompacta = 44;
    return `<svg viewBox="0 0 ${largura} ${alturaCompacta}" width="100%" style="max-width:${largura}px; display:block;">
      <text x="${largura / 2}" y="20" text-anchor="middle" font-size="15" font-weight="600" fill="var(--text)" font-family="'IBM Plex Mono',monospace">${prefixo}${p.valor.toLocaleString('pt-BR', { minimumFractionDigits: casasDecimais, maximumFractionDigits: casasDecimais })}${sufixo}</text>
      <text x="${largura / 2}" y="37" text-anchor="middle" font-size="10" fill="var(--muted)" font-family="Inter,sans-serif">${p.label}</text>
    </svg>`;
  }

  const valores = pontos.map(p => p.valor);
  const min = Math.min(...valores), max = Math.max(...valores);
  const faixa = (max - min) || 1;
  const x = i => margem.esq + (i / (pontos.length - 1)) * areaLargura;
  const y = v => margem.topo + areaAltura - ((v - min) / faixa) * areaAltura;

  const linha = pontos.map((p, i) => `${i === 0 ? 'M' : 'L'} ${x(i).toFixed(1)} ${y(p.valor).toFixed(1)}`).join(' ');
  const pontosCirculos = pontos.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.valor).toFixed(1)}" r="3" fill="var(--gold-soft)" />`).join('');
  const rotulos = pontos.map((p, i) => `<text x="${x(i).toFixed(1)}" y="${altura - 6}" text-anchor="middle" font-size="9" fill="var(--muted)" font-family="Inter,sans-serif">${p.label}</text>`).join('');
  const ultimo = pontos[pontos.length - 1];
  // O último ponto é sempre o mais à direita do gráfico — centralizar o
  // rótulo nele (text-anchor middle) fazia o texto estourar a borda
  // direita do viewBox e cortar (ex: "R$ 5,23" virando "R$ 5,"). Ancorado
  // em "end" o texto cresce pra esquerda, a partir da borda da área útil,
  // então sempre cabe.
  const xRotuloUltimo = Math.min(x(pontos.length - 1) + 2, largura - margem.dir);
  const yRotuloUltimo = Math.max(y(ultimo.valor) - 10, 12);

  return `<svg viewBox="0 0 ${largura} ${altura}" width="100%" style="max-width:${largura}px;">
    <path d="${linha}" fill="none" stroke="var(--gold-soft)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />
    ${pontosCirculos}
    <text x="${xRotuloUltimo.toFixed(1)}" y="${yRotuloUltimo.toFixed(1)}" text-anchor="end" font-size="11" font-weight="600" fill="var(--text)" font-family="'IBM Plex Mono',monospace">${prefixo}${ultimo.valor.toLocaleString('pt-BR', { minimumFractionDigits: casasDecimais, maximumFractionDigits: casasDecimais })}${sufixo}</text>
    ${rotulos}
  </svg>`;
}

// Rótulos/formatação de cada indicador pro gráfico — só entra aqui quem
// faz sentido visualizar (Bitcoin/Ethereum ficam de fora dos gráficos de
// linha por terem escala muito diferente e mais volatilidade, o que
// distorceria a leitura junto dos outros; continuam no boletim normal).
const CONFIG_GRAFICO_TAXAS = [
  { chave: 'selic', label: 'Selic' },
  { chave: 'cdi', label: 'CDI' },
  { chave: 'ipca_12m', label: 'IPCA (12m)' },
  { chave: 'igpm_mensal', label: 'IGP-M (mensal)' },
  { chave: 'desemprego_pnad', label: 'Desemprego (PNAD)' },
];
const CONFIG_GRAFICO_COTACOES = [
  { chave: 'ibovespa', label: 'Ibovespa', prefixo: '', sufixo: ' pts', casasDecimais: 0 },
  { chave: 'ifix', label: 'IFIX', prefixo: '', sufixo: ' pts', casasDecimais: 0 },
  { chave: 'dolar', label: 'Dólar', prefixo: 'R$ ', sufixo: '', casasDecimais: 2 },
  { chave: 'euro', label: 'Euro', prefixo: 'R$ ', sufixo: '', casasDecimais: 2 },
];

// Só aparece nos primeiros dias do mês (a média do mês que acabou de
// fechar) — depois disso, vira "notícia velha" e some sozinho no
// próximo boletim, sem precisar apagar nada manualmente.
const DIAS_MOSTRAR_GRAFICO_MENSAL = 5;

function montarGraficoMensalHtml(agora) {
  if (agora.getDate() > DIAS_MOSTRAR_GRAFICO_MENSAL) return '';

  const medias = lerJsonSeExistir(CAMINHO_MEDIAS_MENSAIS, []);
  if (medias.length === 0) return '';

  const mesAnterior = new Date(agora.getFullYear(), agora.getMonth() - 1, 1);
  const anoMesAnterior = `${mesAnterior.getFullYear()}-${String(mesAnterior.getMonth() + 1).padStart(2, '0')}`;
  const registroMesAnterior = medias.find(m => m.mes === anoMesAnterior);
  if (!registroMesAnterior) return ''; // nada calculado ainda pro mês passado

  const itensTaxas = CONFIG_GRAFICO_TAXAS
    .filter(c => typeof registroMesAnterior.medias[c.chave] === 'number')
    .map(c => ({ label: c.label, valor: registroMesAnterior.medias[c.chave], sufixo: '%' }));

  const graficoLinhaHtml = CONFIG_GRAFICO_COTACOES.map(c => {
    const pontos = medias
      .filter(m => typeof m.medias[c.chave] === 'number')
      .slice(-6) // últimos 6 meses no máximo, pra não espremer o gráfico
      .map(m => ({ label: m.label.split(' de ')[0].slice(0, 3), valor: m.medias[c.chave] }));
    if (pontos.length === 0) return '';
    return `
      <div class="indicator" style="text-align:center;">
        <div class="label" style="justify-content:center;">${c.label}</div>
        <div style="margin-top:4px;">${gerarGraficoLinhaSVG(pontos, c)}</div>
      </div>`;
  }).filter(Boolean).join('\n');

  const avisoParcial = registroMesAnterior.parcial
    ? `<p style="font-size:11px; color:var(--muted); margin:8px 0 0; font-family:Inter,sans-serif;">* Média parcial — considerando ${registroMesAnterior.dias_considerados} dia(s) úteis registrados naquele mês (recurso novo, ainda coletando histórico completo).</p>`
    : '';

  return `
<div style="background:var(--card); border:1px solid var(--card-border); border-radius:12px; padding:16px; margin-bottom:24px;">
  <h2 class="section" style="margin-top:0;">📊 Resumo de ${registroMesAnterior.label}</h2>
  ${itensTaxas.length ? gerarGraficoBarrasSVG(itensTaxas) : ''}
  ${graficoLinhaHtml ? `<div class="grid" style="margin-top:18px;">${graficoLinhaHtml}</div>` : ''}
  ${avisoParcial}
</div>`;
}

async function main() {
  fs.mkdirSync(PASTA_BOLETINS, { recursive: true });

  const agora = agoraSaoPaulo();
  const dataArquivo = formatarDataArquivo(agora); // DD-MM-AAAA
  const dataExtenso = formatarDataExtenso(agora);

  const indices = await carregarIndices();
  const noticiasRaw = lerJsonSeExistir(path.join(RAIZ, 'noticias.json'), { destaques: [], top3: [] });
  const ranking = lerJsonSeExistir(path.join(RAIZ, 'ranking.json'), {});

  // Histórico de indicadores (pra médias mensais) — grava o retrato de
  // hoje, e se hoje for dia 1, calcula a média do mês que acabou de
  // fechar (ver comentário nas funções pra detalhes).
  const snapshotIndicadores = extrairSnapshotIndicadores(indices);
  const historicoIndicadores = atualizarHistoricoIndicadores(snapshotIndicadores, agora);
  gerarMediaMensalSeAplicavel(agora, historicoIndicadores);

  // Compatibilidade: o coletor de notícias passou a gerar dois grupos
  // separados ({ destaques, top3 }) em vez de uma lista única — mas se por
  // algum motivo o noticias.json ainda estiver no formato antigo (lista
  // simples, de antes dessa mudança, ou de uma execução anterior do robô
  // que ainda não rodou com a versão nova), usamos a mesma lista pros dois
  // blocos, em vez de quebrar a geração do boletim.
  const noticiasDestaques = Array.isArray(noticiasRaw) ? noticiasRaw : (noticiasRaw.destaques || []);
  const noticiasTop3 = Array.isArray(noticiasRaw) ? noticiasRaw : (noticiasRaw.top3 || []);

  const indicadoresHtml = montarIndicadoresHtml(indices);
  const graficoMensalHtml = montarGraficoMensalHtml(agora);
  const tabelaFiisHtml = montarTabelaFiis(ranking);
  const tabelaAcoesHtml = montarTabelaAcoes(ranking);
  const noticiasHtml = montarNoticiasHtml(noticiasTop3);
  const { destaques, alerta } = carregarEditorial(noticiasDestaques);
  const destaquesHtml = montarDestaquesHtml(destaques);

  const html = montarHtml({
    dataExtenso,
    dataArquivo,
    indicadoresHtml,
    graficoMensalHtml,
    destaquesHtml,
    tabelaFiisHtml,
    tabelaAcoesHtml,
    noticiasHtml,
    alertaTexto: alerta,
  });

  const nomeArquivo = `Boletim_de_Mercado_${dataArquivo}.html`;
  fs.writeFileSync(path.join(PASTA_BOLETINS, nomeArquivo), html, 'utf-8');
  console.log(`[boletim] Gerado: boletins/${nomeArquivo}`);

  // Atualiza o índice usado pelo site (boletins/index.json)
  const caminhoIndice = path.join(PASTA_BOLETINS, 'index.json');
  let indiceAtual = lerJsonSeExistir(caminhoIndice, []);

  // Evita duplicar entrada se o robô rodar 2x no mesmo dia
  indiceAtual = indiceAtual.filter(e => e.arquivo !== nomeArquivo);
  indiceAtual.unshift({
    arquivo: nomeArquivo,
    dataIso: agora.toISOString(),
    dataExibicao: dataArquivo,
    labelDia: dataExtenso,
  });

  indiceAtual = reconciliarComPasta(indiceAtual);
  indiceAtual = removerEntradasSemArquivo(indiceAtual);
  indiceAtual = limparBoletinsAntigos(indiceAtual, agora.getTime());
  // Mantém sempre ordenado do mais novo pro mais antigo
  indiceAtual.sort((a, b) => new Date(b.dataIso) - new Date(a.dataIso));

  fs.writeFileSync(caminhoIndice, JSON.stringify(indiceAtual, null, 2), 'utf-8');
  console.log(`[boletim] Índice atualizado: boletins/index.json (${indiceAtual.length} boletim(ns) no mês)`);

  gerarSitemap(indiceAtual);

  await notificarAssinantes({ dataExtenso, nomeArquivo, indices });
}

main().catch(erro => {
  console.error('[boletim] Erro fatal:', erro);
  process.exit(1);
});
