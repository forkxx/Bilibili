"""Converte o secret YOUTUBE_COOKIES para o formato cookies.txt (Netscape) que o yt-dlp exige.

Aceita o que as extensões e o navegador costumam exportar:
  - cookies.txt (Netscape), com ou sem a linha "# Netscape HTTP Cookie File" no topo, e com
    espaços no lugar das tabulações (acontece ao copiar e colar);
  - JSON (Cookie-Editor, EditThisCookie...): uma lista de objetos com name/value/domain;
  - cabeçalho "Cookie:" copiado do navegador ("NOME=valor; OUTRO=valor").
Só biblioteca padrão.
"""

from __future__ import annotations

import json
import re

HEADER = "# Netscape HTTP Cookie File"
FAR_FUTURE = 2_000_000_000  # 2033: cookies sem validade informada


def _line(domain: str, path: str, secure: bool, expires, name: str, value: str, http_only: bool = False) -> str:
    domain = domain or ".youtube.com"
    flag = "TRUE" if domain.startswith(".") else "FALSE"
    try:
        exp = int(float(expires)) if expires not in (None, "") else 0
    except (TypeError, ValueError):
        exp = 0
    prefix = "#HttpOnly_" if http_only else ""
    return "\t".join([prefix + domain, flag, path or "/", "TRUE" if secure else "FALSE",
                      str(exp or FAR_FUTURE), name, value])


def _from_json(data) -> list[str]:
    if isinstance(data, dict):
        data = data.get("cookies") or data.get("cookie_info", {}).get("cookies") or []
    out = []
    for c in data if isinstance(data, list) else []:
        if not isinstance(c, dict) or not c.get("name"):
            continue
        out.append(_line(c.get("domain") or c.get("host") or "", c.get("path") or "/",
                         bool(c.get("secure")), c.get("expirationDate") or c.get("expires") or c.get("expiry"),
                         str(c["name"]), str(c.get("value") or ""), bool(c.get("httpOnly"))))
    return out


def _from_header(text: str) -> list[str]:
    text = re.sub(r"^\s*cookie\s*:\s*", "", text, flags=re.I)
    out = []
    for part in text.split(";"):
        if "=" not in part:
            continue
        name, value = part.strip().split("=", 1)
        if name:
            out.append(_line(".youtube.com", "/", True, None, name.strip(), value.strip()))
    return out


def to_netscape(raw: str) -> str:
    text = (raw or "").strip().lstrip("﻿")
    if not text:
        return ""
    if text[0] in "[{":
        try:
            lines = _from_json(json.loads(text))
            if lines:
                return HEADER + "\n" + "\n".join(lines) + "\n"
        except ValueError:
            pass
    rows = text.splitlines()
    if len(rows) == 1 and "\t" not in text and "=" in text and ";" in text:
        return HEADER + "\n" + "\n".join(_from_header(text)) + "\n"
    out = [HEADER]
    for row in rows:
        row = row.rstrip("\r")
        s = row.strip()
        if not s:
            continue
        if s.startswith("#") and not s.startswith("#HttpOnly_"):
            continue  # comentários e o cabeçalho original (o nosso já está no topo)
        if "\t" not in s:
            parts = s.split()
            if len(parts) == 7:
                s = "\t".join(parts)
            elif len(parts) == 6:  # valor vazio
                s = "\t".join(parts + [""])
        out.append(s)
    return "\n".join(out) + "\n"
