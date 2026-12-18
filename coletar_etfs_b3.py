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

Saída: data/etfs_b3.json
---------------------------------------------------------------------
"""

import base64
import json
import os
import re
import sys
from datetime import datetime, timezone

import lxml.html
import requests

URL_API_B3 = "https://sistemaswebb3-listados.b3.com.br/fundsListedProxy/Search/GetListFunds"
URL_BORAINVESTIR = "https://borainvestir.b3.com.br/cotacoes/etfs/"
TIPO_ETF = "ETF"
TAMANHO_PAGINA = 100
TIMEOUT = 30
CAMINHO_SAIDA = "data/etfs_b3.json"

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

    saida = {
        "_leia_me": (
            "Cadastro de ETFs negociados na B3, de DUAS fontes fundidas pelo ticker: a API "
            "oficial de fundos listados da B3 (typeFund=ETF) e a página pública de cotações "
            "do borainvestir.b3.com.br (o portal de educação do investidor da própria B3). "
            "Nenhuma das duas sozinha é completa — por isso a fusão. 'classe_ativo', 'gestor' "
            "e 'indice_referencia' só vêm preenchidos para os ativos que aparecem no "
            "borainvestir. Alimenta só a sugestão de autocomplete de ticker do site — não é "
            "fonte de cotação, preço nem dividendo: isso continua vindo da HG Brasil (ou, "
            "quando ela não tiver o ativo, não há cotação ao vivo disponível no site hoje)."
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
    print(f"\n  {CAMINHO_SAIDA} gravado ({tamanho:.0f} KB) — {len(etfs)} ETFs")
    return 0


if __name__ == "__main__":
    sys.exit(main())
