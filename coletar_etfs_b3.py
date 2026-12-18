#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
coletar_etfs_b3.py
---------------------------------------------------------------------
Baixa o cadastro de ETFs negociados na B3 e grava em data/etfs_b3.json
— alimenta a <datalist> de autocomplete de ticker compartilhada por
quase todo campo de ativo do site (Consulta Rápida, Carteira de
Rendimentos, Minha Carteira, Alertas de Preço...).

Por que DUAS fontes
-------------------
A primeira versão deste robô usava só a API oficial da B3
(fundsListedProxy/Search/GetListFunds, typeFund=ETF — a mesma que
coletar_mercado.py já usa pra FI-Infra). Ela cobre 142 fundos, mas
EXCLUI os ETFs de renda fixa mais novos — NLFA11 (Nu Asset) e LTBX11
(XP) foram os dois casos reais que expuseram isso: a própria B3 não os
classifica como typeFund="ETF" nesse endpoint, são registrados como
"Classe de Índice", uma categoria técnica diferente — mesmo sendo
chamados de ETF por toda a imprensa financeira e negociados
normalmente na bolsa.

O borainvestir.b3.com.br (o portal de educação do investidor da
própria B3) tem uma página só com TODOS os ativos que ELE chama de ETF
— https://borainvestir.b3.com.br/cotacoes/etfs/ — e essa lista INCLUI
NLFA11 e LTBX11. Ela é renderizada no servidor (WordPress), sem
paginação nem chamada AJAX separada: a tabela inteira (522 ativos em
18/12/2026) já vem no HTML da primeira requisição.

Nenhuma das duas é um superconjunto da outra — tem ativos na API oficial
que ainda não apareceram no borainvestir (provavelmente lag editorial:
o cadastro da B3 é atualizado antes da página do portal) e vice-versa.
Por isso o robô busca as DUAS e funde pelo ticker, preferindo os campos
mais ricos do borainvestir (nome completo, classe de ativo, gestor,
índice de referência) quando o ativo aparece nela, e caindo pro nome da
API oficial quando só ela tem o ativo.

Formato de cada fonte
---------------------
API oficial (JSON):
  GET https://sistemaswebb3-listados.b3.com.br/fundsListedProxy/Search/GetListFunds/{b64}
    {b64} = base64 de {"language":"pt-br","pageNumber":N,"pageSize":100,
    "typeFund":"ETF","keyword":""} — a B3 recusa pageSize > 100, pagina.
  results: [{ acronym, fundName, tradingName }]
  O ticker negociado é acronym + "11" (confirmado contra tickers
  conhecidos: BOVA -> BOVA11, BOVV -> BOVV11, IVVB -> IVVB11).

borainvestir (HTML, tabela <table><tbody>):
  GET https://borainvestir.b3.com.br/cotacoes/etfs/
  Colunas: Código | Nome | Classe de ativo | Gestor | Índice de
  referência | Rent. 1 ano | Rent. mês | Rent. dia
  O ticker já vem pronto na 1ª coluna (não precisa somar "11" — aqui
  aparecem também ETPs com sufixo "39", como CBTC39).

Cotação alternativa pros ativos sem HG Brasil
--------------------------------------------------------------
Pedido do usuário depois de testar NLFA11/LTBX11 no site: o ticker já
aparece reconhecido (via este robô), mas a Consulta Rápida não consegue
mostrar PREÇO nenhum, porque a fonte de cotação ao vivo do site (HG
Brasil) não tem esses dois.

Primeira versão disso usava só o Yahoo Finance, mas o usuário reparou
que ficava "muito pouca informação" — só preço — comparado com a própria
página individual do ativo no borainvestir.b3.com.br (ex.:
https://borainvestir.b3.com.br/cotacoes/etfs/LTBX11/), que já tem
valor atual, mín/máx do dia e rentabilidade do dia/mês/ano, renderizados
no servidor (mesmo HTML estático do resto do site, sem precisar de
JavaScript). Por isso a ordem agora é:
  1) borainvestir.b3.com.br/cotacoes/etfs/{ticker}/ — fonte PRINCIPAL,
     mais rica, e é a própria B3 (mesma fonte já usada pro cadastro). Dá
     404 limpo pro ticker que ela não lista (confirmado: alguns ETFs só
     aparecem na API oficial, não no catálogo do borainvestir — ex.:
     BDEV11, MUND11, SPBB11).
  2) Yahoo Finance (query1.finance.yahoo.com/v8/finance/chart, mesmo
     endpoint não-oficial usado no robô de Reinvestimento de
     Dividendos) — fallback só pros tickers que o borainvestir não
     lista, pra não perder a cobertura que ele já tinha.

Nenhuma das duas libera CORS pro navegador (confirmado testando as
duas) — por isso a cotação alternativa é sempre coletada aqui, 1x por
dia, e só consumida como dado já pronto pelo site, nunca com uma
chamada ao vivo do navegador.

Escopo deliberadamente limitado a dois filtros, pra não disparar
centenas de requisições inúteis por dia:
  1) só ativos que a HG Brasil REALMENTE não tem (checado em lote,
     /v2/finance/quotes, 5 por vez — mesmo limite que o resto do site
     já usa) — a grande maioria dos ~549 ETFs já tem HG Brasil normal;
  2) só terminados em "11" (o formato clássico de FII/ETF/cota da B3).
     Ficam de fora os ~300 ETPs com sufixo "39" (BDRs de criptomoedas e
     fundos de país/setor da iShares/21Shares, ex.: BITC11, CBTC39) —
     são um universo bem mais nichado, fora do foco de um site de
     dividendos, e tentar todos multiplicaria por 3-4x o tempo do robô
     pra um público que praticamente não busca esses tickers.

Precisa de HGBRASIL_TOKEN (a mesma chave de servidor usada pelo
coletar_mercado.py) pra checar a cobertura. Se a variável não estiver
definida, o robô pula essa etapa inteira e grava o cadastro sem
cotação alternativa — nunca quebra o resto por causa disso.

Saída: data/etfs_b3.json
---------------------------------------------------------------------
"""

import base64
import json
import os
import re
import sys
import time
from datetime import datetime, timezone

import lxml.html
import requests

URL_API_B3 = "https://sistemaswebb3-listados.b3.com.br/fundsListedProxy/Search/GetListFunds"
URL_BORAINVESTIR = "https://borainvestir.b3.com.br/cotacoes/etfs/"
URL_HG_QUOTES = "https://api.hgbrasil.com/v2/finance/quotes"
URL_YAHOO_CHART = "https://query1.finance.yahoo.com/v8/finance/chart/{ticker}.SA"
TIPO_ETF = "ETF"
TAMANHO_PAGINA = 100
TIMEOUT = 30
CAMINHO_SAIDA = "data/etfs_b3.json"
CHAVE_HG = os.environ.get("HGBRASIL_TOKEN", "").strip()
LOTE_HG_QUOTES = 5  # a HG limita cotações a 5 tickers por requisição
PAUSA_ENTRE_CHAMADAS = 0.2  # só pra não martelar os dois servidores sem necessidade

UA_NAVEGADOR = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
    )
}


def _b64(payload):
    return base64.b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")


def buscar_api_oficial():
    """Cadastro oficial da B3 (typeFund=ETF). Pagina porque a B3 recusa
    pageSize > 100."""
    etfs, pagina, total_paginas = [], 1, 1
    while pagina <= total_paginas:
        url = f"{URL_API_B3}/" + _b64({
            "language": "pt-br", "pageNumber": pagina, "pageSize": TAMANHO_PAGINA,
            "typeFund": TIPO_ETF, "keyword": "",
        })
        resp = requests.get(url, headers=UA_NAVEGADOR, timeout=TIMEOUT)
        resp.raise_for_status()
        dados = resp.json()
        for linha in dados.get("results") or []:
            sigla = (linha.get("acronym") or "").strip().upper()
            if not sigla:
                continue
            etfs.append({
                "ticker": sigla + "11",
                "nome": (linha.get("fundName") or "").strip(),
                "nome_curto": (linha.get("tradingName") or "").strip(),
            })
        total_paginas = int((dados.get("page") or {}).get("totalPages") or 1)
        print(f"  API oficial B3 — página {pagina}/{total_paginas}: {len(dados.get('results') or [])} ETFs")
        pagina += 1
    return etfs


def _texto(el):
    return re.sub(r"\s+", " ", (el.text_content() or "")).strip()


def buscar_borainvestir():
    """Página pública de cotações de ETF do borainvestir.b3.com.br —
    renderizada no servidor, sem paginação nem AJAX (toda a tabela já
    vem na resposta)."""
    resp = requests.get(URL_BORAINVESTIR, headers=UA_NAVEGADOR, timeout=TIMEOUT)
    resp.raise_for_status()
    arvore = lxml.html.fromstring(resp.text)
    linhas = arvore.xpath("//table/tbody/tr")
    etfs = []
    for linha in linhas:
        celulas = linha.xpath("./td")
        if len(celulas) < 5:
            continue
        links = celulas[0].xpath("./a")
        texto_ticker = _texto(links[0]) if links else _texto(celulas[0])
        ticker = texto_ticker.split()[0] if texto_ticker else ""
        if not ticker:
            continue
        etfs.append({
            "ticker": ticker.upper(),
            "nome": _texto(celulas[1]),
            "classe_ativo": _texto(celulas[2]),
            "gestor": _texto(celulas[3]),
            "indice_referencia": _texto(celulas[4]),
        })
    print(f"  borainvestir.b3.com.br: {len(etfs)} ETFs")
    return etfs


def checar_cobertura_hg_brasil(tickers):
    """Quais desses tickers a HG Brasil (nossa fonte de cotação ao vivo no
    site) realmente tem — em lotes de 5, o limite da API pra cotações.
    Sem HGBRASIL_TOKEN, não dá pra checar nada: devolve conjunto vazio (o
    chamador trata isso como "nenhum coberto" e segue em frente sem travar
    o robô todo por falta dessa chave)."""
    if not CHAVE_HG:
        print("  AVISO: HGBRASIL_TOKEN não definido — pulando checagem de cobertura da HG Brasil.", file=sys.stderr)
        return set()
    cobertos = set()
    lotes = [tickers[i:i + LOTE_HG_QUOTES] for i in range(0, len(tickers), LOTE_HG_QUOTES)]
    for lote in lotes:
        try:
            resp = requests.get(URL_HG_QUOTES, params={
                "key": CHAVE_HG, "symbols": ",".join(f"B3:{t}" for t in lote),
            }, timeout=TIMEOUT)
            resp.raise_for_status()
            resultados = (resp.json().get("results") or [])
            for r in resultados:
                simbolo = (r.get("symbol") or "").replace("B3:", "").strip().upper()
                if simbolo and (r.get("quote") or {}).get("value") is not None:
                    cobertos.add(simbolo)
        except (requests.RequestException, ValueError) as e:
            print(f"  AVISO: falha checando cobertura HG Brasil do lote {lote}: {e}", file=sys.stderr)
        time.sleep(PAUSA_ENTRE_CHAMADAS)
    return cobertos


def _num_pt(texto):
    """'27,49' -> 27.49, '0,07%' -> 0.07, '-' / 'Não disponível' -> None —
    número no formato pt-BR que o borainvestir usa em toda a página."""
    texto = (texto or "").strip()
    if not texto or texto in ("-", "—"):
        return None
    texto = texto.replace("%", "").strip().replace(".", "").replace(",", ".")
    try:
        return float(texto)
    except ValueError:
        return None


def buscar_cotacao_borainvestir(ticker):
    """Cotação alternativa pro ticker, na própria página individual do
    ativo no borainvestir (ex.: /cotacoes/etfs/LTBX11/) — bem mais rica
    que o Yahoo Finance (tem mín/máx do dia e rentabilidade do dia/mês/
    ano, não só o preço). Devolve None se o borainvestir não listar esse
    ticker (404 limpo — confirmado que nem todo ETF da API oficial está
    no catálogo dele) ou se a página não tiver o valor atual."""
    try:
        resp = requests.get(f"{URL_BORAINVESTIR}{ticker}/", headers=UA_NAVEGADOR, timeout=TIMEOUT)
        if resp.status_code == 404:
            return None
        resp.raise_for_status()
        arvore = lxml.html.fromstring(resp.text)
        campos = {}
        for item in arvore.xpath('//li[contains(@class,"asset__info__item")]'):
            valor, desc = item.xpath(".//span"), item.xpath(".//p")
            if valor and desc:
                campos[_texto(desc[0])] = _texto(valor[0])
        preco = _num_pt(campos.get("Valor atual (R$)"))
        if preco is None:
            return None
        return {
            "preco": preco,
            "minimo_dia": _num_pt(campos.get("Mín (dia)")),
            "maximo_dia": _num_pt(campos.get("Máx (dia)")),
            "variacao_dia_pct": _num_pt(campos.get("Renta. dia")),
            "variacao_mes_pct": _num_pt(campos.get("Renta. mês")),
            "variacao_ano_pct": _num_pt(campos.get("Renta. ano")),
            "atualizado_em": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "fonte": "borainvestir.b3.com.br",
        }
    except requests.RequestException as e:
        print(f"  AVISO: falha buscando cotação borainvestir de {ticker}: {e}", file=sys.stderr)
        return None


def buscar_cotacao_yahoo(ticker):
    """Fallback pro ticker que o borainvestir não lista (ex.: BDEV11,
    MUND11, SPBB11 — confirmado que existem na API oficial da B3 mas não
    no catálogo do borainvestir). Mesmo endpoint não-oficial já usado no
    coletar_reinv_yahoo.py. Devolve None se o Yahoo também não tiver o
    ativo ou se a chamada falhar por qualquer motivo — nunca propaga
    erro, só reporta."""
    try:
        resp = requests.get(
            URL_YAHOO_CHART.format(ticker=ticker),
            params={"range": "5d", "interval": "1d"},
            headers=UA_NAVEGADOR, timeout=TIMEOUT,
        )
        if resp.status_code == 404:
            return None
        resp.raise_for_status()
        meta = (((resp.json() or {}).get("chart") or {}).get("result") or [{}])[0].get("meta") or {}
        preco = meta.get("regularMarketPrice")
        if preco is None:
            return None
        return {
            "preco": preco,
            "minimo_dia": meta.get("regularMarketDayLow"),
            "maximo_dia": meta.get("regularMarketDayHigh"),
            "variacao_dia_pct": meta.get("regularMarketChangePercent"),
            "variacao_mes_pct": None,
            "variacao_ano_pct": None,
            "atualizado_em": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "fonte": "Yahoo Finance",
        }
    except (requests.RequestException, ValueError, KeyError, IndexError) as e:
        print(f"  AVISO: falha buscando cotação Yahoo de {ticker}: {e}", file=sys.stderr)
        return None


def enriquecer_com_cotacao_alternativa(etfs):
    """Pros ETFs terminados em '11' que a HG Brasil não cobre, tenta uma
    cotação alternativa — primeiro no borainvestir (mais rica), e só cai
    pro Yahoo Finance se o borainvestir não listar o ticker. É o caso
    real que motivou isso (NLFA11, LTBX11: a HG Brasil não tem, mas são
    negociados normalmente). Fica de fora de propósito o sufixo '39'
    (ETPs de criptomoeda/país, bem mais nichados) — ver docstring do
    módulo."""
    candidatos = [e["ticker"] for e in etfs if e["ticker"].endswith("11")]
    if not candidatos:
        return etfs
    cobertos = checar_cobertura_hg_brasil(candidatos)
    sem_cobertura = [t for t in candidatos if t not in cobertos]
    if not sem_cobertura:
        print("  Cobertura HG Brasil: todos os ETFs terminados em '11' já têm cotação.")
        return etfs
    print(f"  Cobertura HG Brasil: {len(sem_cobertura)} ETFs sem cotação — tentando borainvestir/Yahoo Finance...")
    cotacoes, via_yahoo = {}, 0
    for ticker in sem_cobertura:
        cotacao = buscar_cotacao_borainvestir(ticker)
        time.sleep(PAUSA_ENTRE_CHAMADAS)
        if not cotacao:
            cotacao = buscar_cotacao_yahoo(ticker)
            time.sleep(PAUSA_ENTRE_CHAMADAS)
            if cotacao:
                via_yahoo += 1
        if cotacao:
            cotacoes[ticker] = cotacao
    print(f"  Cotação alternativa: {len(cotacoes)}/{len(sem_cobertura)} ETFs encontrados "
          f"({len(cotacoes) - via_yahoo} via borainvestir, {via_yahoo} via Yahoo Finance).")
    for e in etfs:
        e["cotacao_alternativa"] = cotacoes.get(e["ticker"])
    return etfs


def fundir(api_oficial, borainvestir):
    """União pelo ticker — prefere os campos mais ricos do borainvestir
    quando o ativo aparece lá; cai pro nome da API oficial quando só ela
    tem o ativo."""
    por_ticker = {}
    for e in api_oficial:
        por_ticker[e["ticker"]] = {
            "ticker": e["ticker"], "nome": e["nome"], "nome_curto": e["nome_curto"],
            "classe_ativo": None, "gestor": None, "indice_referencia": None,
        }
    for e in borainvestir:
        existente = por_ticker.get(e["ticker"], {"ticker": e["ticker"], "nome_curto": None})
        existente["nome"] = e["nome"] or existente.get("nome")
        existente["classe_ativo"] = e["classe_ativo"]
        existente["gestor"] = e["gestor"]
        existente["indice_referencia"] = e["indice_referencia"]
        existente.setdefault("nome_curto", None)
        por_ticker[e["ticker"]] = existente
    return sorted(por_ticker.values(), key=lambda e: e["ticker"])


def main():
    print("Coletando cadastro de ETFs da B3 (API oficial + borainvestir)...")
    api_oficial, borainvestir = [], []
    try:
        api_oficial = buscar_api_oficial()
    except requests.RequestException as e:
        print(f"AVISO: falha na API oficial da B3: {e}", file=sys.stderr)
    try:
        borainvestir = buscar_borainvestir()
    except requests.RequestException as e:
        print(f"AVISO: falha no borainvestir: {e}", file=sys.stderr)

    if not api_oficial and not borainvestir:
        print("ERRO: as duas fontes falharam — não grava nada.", file=sys.stderr)
        return 1

    etfs = fundir(api_oficial, borainvestir)
    if not etfs:
        print("ERRO: fusão resultou em lista vazia — provável mudança de formato.", file=sys.stderr)
        return 1

    so_api = sum(1 for e in etfs if e["classe_ativo"] is None)
    so_bora = sum(1 for e in etfs if e["nome_curto"] is None)
    print(f"\n  {len(etfs)} ETFs únicos ({so_api} só na API oficial, {so_bora} só no borainvestir)")

    etfs = enriquecer_com_cotacao_alternativa(etfs)
    com_cotacao_alt = sum(1 for e in etfs if e.get("cotacao_alternativa"))

    saida = {
        "_leia_me": (
            "Cadastro de ETFs negociados na B3, de DUAS fontes fundidas pelo ticker: a API "
            "oficial de fundos listados da B3 (typeFund=ETF) e a página pública de cotações "
            "do borainvestir.b3.com.br (o portal de educação do investidor da própria B3). "
            "Nenhuma das duas sozinha é completa — por isso a fusão. 'classe_ativo', 'gestor' "
            "e 'indice_referencia' só vêm preenchidos para os ativos que aparecem no "
            "borainvestir. Alimenta só a sugestão de autocomplete de ticker do site — não é "
            "fonte de cotação, preço nem dividendo: isso continua vindo da HG Brasil. Exceção: "
            "'cotacao_alternativa' traz um snapshot diário (preço, mín/máx do dia, rentabilidade "
            "do dia/mês/ano — não cotação ao vivo) só para os ETFs terminados em '11' que a HG "
            "Brasil ainda não cobre, buscado na página individual do ativo no borainvestir.b3.com.br "
            "(fonte principal) e, só quando o borainvestir não lista o ticker, no Yahoo Finance "
            "(fallback — por isso 'fonte' varia por ativo). Null quando a HG Brasil já cobre o "
            "ativo ou quando nenhuma das duas fontes o encontrou."
        ),
        "fontes": {
            "api_oficial": "https://sistemaswebb3-listados.b3.com.br/fundsListedPage/ETF",
            "borainvestir": URL_BORAINVESTIR,
        },
        "atualizado_em": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "total": len(etfs),
        "etfs": etfs,
    }

    os.makedirs(os.path.dirname(CAMINHO_SAIDA), exist_ok=True)
    with open(CAMINHO_SAIDA, "w", encoding="utf-8") as arquivo:
        json.dump(saida, arquivo, ensure_ascii=False, indent=1)

    tamanho = os.path.getsize(CAMINHO_SAIDA) / 1024
    print(f"\n  {CAMINHO_SAIDA} gravado ({tamanho:.0f} KB) — {len(etfs)} ETFs, "
          f"{com_cotacao_alt} com cotação alternativa (Yahoo Finance)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
