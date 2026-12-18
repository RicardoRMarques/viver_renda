#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
coletar_etfs_b3.py
---------------------------------------------------------------------
Baixa o cadastro OFICIAL de ETFs listados na B3 e grava em
data/etfs_b3.json — alimenta a <datalist> de autocomplete de ticker
compartilhada por quase todo campo de ativo do site (Consulta Rápida,
Carteira de Rendimentos, Minha Carteira, Alertas de Preço...).

Por que este robô existe
------------------------
O site já tem uma lista estática de ~150 tickers mais comuns
(CARTEIRA_TICKERS_SUGERIDOS, no index.html) e um autocomplete "vivo" via
HG Brasil (/v2/finance/tickers). Nenhum dos dois cobre o universo real
de ETFs da B3: a lista estática só tem os mais negociados, e a HG
Brasil simplesmente não indexou vários ETFs mais novos/de nicho (ex.:
NLFA11 e LTBX11 — confirmado em produção, a API dela devolve
"Ticker inválido" pros dois, mesmo sendo ETFs reais e negociados).

A B3 mantém o cadastro completo e público — é a mesma fonte que
coletar_mercado.py já usa pra FI-Infra (fundsListedProxy/Search/
GetListFunds), só com typeFund="ETF" em vez de "FI-INFRA".

Formato da resposta (descoberto testando, mesmo padrão do FI-Infra)
--------------------------------------------------------------------
GET https://sistemaswebb3-listados.b3.com.br/fundsListedProxy/Search/GetListFunds/{b64}
  onde {b64} é base64 de {"language":"pt-br","pageNumber":N,"pageSize":100,
  "typeFund":"ETF","keyword":""} — a B3 recusa pageSize > 100, então pagina.

  results: [{ id, acronym, fundName, tradingName, typeName }]

  "acronym" é o código-base do fundo (ex.: "BOVA"); o ticker negociado
  na B3 é acronym + "11" (confirmado contra tickers conhecidos: BOVA ->
  BOVA11, BOVV -> BOVV11, IVVB -> IVVB11 — todos ETFs reais).

Saída: data/etfs_b3.json
---------------------------------------------------------------------
"""

import base64
import json
import os
import sys
from datetime import datetime, timezone

import requests

URL_BASE = "https://sistemaswebb3-listados.b3.com.br/fundsListedProxy/Search/GetListFunds"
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


def buscar_etfs():
    """Todos os ETFs listados na B3 (142 em 18/12/2026). Pagina porque a
    B3 recusa pageSize > 100."""
    etfs, pagina, total_paginas = [], 1, 1
    while pagina <= total_paginas:
        url = f"{URL_BASE}/" + _b64({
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
        print(f"  página {pagina}/{total_paginas}: {len(dados.get('results') or [])} ETFs")
        pagina += 1
    return etfs


def main():
    print("Coletando cadastro de ETFs listados na B3...")
    try:
        etfs = buscar_etfs()
    except requests.RequestException as e:
        print(f"ERRO ao consultar a B3: {e}", file=sys.stderr)
        return 1

    if not etfs:
        print("ERRO: a B3 devolveu uma lista vazia — provável mudança na API, não grava nada.", file=sys.stderr)
        return 1

    # Duplicado de ticker é sinal de mudança no formato (dois fundos não
    # dividem o mesmo código na B3) — detecta em vez de gravar calado.
    tickers = [e["ticker"] for e in etfs]
    duplicados = {t for t in tickers if tickers.count(t) > 1}
    if duplicados:
        print(f"AVISO: tickers duplicados na resposta da B3: {sorted(duplicados)}", file=sys.stderr)

    etfs.sort(key=lambda e: e["ticker"])

    saida = {
        "_leia_me": (
            "Cadastro de ETFs listados na B3 — fonte: fundsListedProxy/Search/GetListFunds "
            "(typeFund=ETF), a mesma API pública que a própria B3 usa na página "
            "https://sistemaswebb3-listados.b3.com.br/fundsListedPage/ETF. "
            "Alimenta só a sugestão de autocomplete de ticker do site — não é fonte de "
            "cotação, preço nem dividendo: isso continua vindo da HG Brasil (ou, quando ela "
            "não tiver o ativo, não há cotação ao vivo disponível no site hoje)."
        ),
        "fonte": "B3 — Fundos Listados (ETF)",
        "fonte_url": "https://sistemaswebb3-listados.b3.com.br/fundsListedPage/ETF",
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
