"""Troca em lote o prefixo do jogo nos títulos dos vídeos que já estão na Bilibili.

"WARCRAFT 3: Fulano vs. Ciclano" -> "【魔兽争霸3】Fulano vs. Ciclano" (regras em worker/game_prefix.py).
Só o título muda: descrição, tags, capa, categoria e o resto são reenviados como estão. Cada edição passa
por uma nova análise da Bilibili.

Variáveis:
  DRY_RUN=1   só lista o que mudaria (padrão)
  LIMIT=N     edita no máximo N vídeos (0 = todos)
  PAUSE=S     segundos entre uma edição e outra (padrão 8)

Só biblioteca padrão. Roda pelo workflow "Trocar prefixos dos títulos".
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
import urllib.parse
import urllib.request

import bili_list
import game_prefix

DRY_RUN = os.environ.get("DRY_RUN", "1").lower() not in ("0", "false", "no", "")
LIMIT = int(os.environ.get("LIMIT", "0") or 0)
PAUSE = float(os.environ.get("PAUSE", "8") or 8)

# Campos do vídeo que o envio pela web aceita (os mesmos que o biliup manda). Só os que existirem entram.
KEEP = ("aid", "copyright", "source", "tid", "tid_v2", "cover", "desc_format_id", "desc", "dynamic", "tag",
        "dolby", "no_reprint", "is_only_self")
DEBUG = os.environ.get("DEBUG", "") == "1"


def log(*a):
    print(*a, flush=True)


def request(jar: dict, url: str, body: dict | None = None) -> dict:
    cookie = "; ".join(f"{k}={v}" for k, v in jar.items())
    headers = {"User-Agent": "Mozilla/5.0", "Referer": "https://member.bilibili.com/platform/upload-manager/article",
               "Origin": "https://member.bilibili.com", "Cookie": cookie}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json;charset=UTF-8"
    req = urllib.request.Request(url, data=data, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def view(jar: dict, bvid: str) -> dict:
    url = "https://member.bilibili.com/x/vupre/web/archive/view?" + urllib.parse.urlencode({"bvid": bvid})
    res = request(jar, url)
    if res.get("code") != 0:
        raise RuntimeError(f"não consegui ler {bvid}: {res.get('code')} {res.get('message')}")
    return res["data"]


def payload(data: dict, title: str) -> dict:
    arc = data.get("archive") or {}
    body = {k: arc[k] for k in KEEP if arc.get(k) is not None}
    body["title"] = title
    body["subtitle"] = {"open": 0, "lan": ""}
    if not body.get("tid_v2"):
        body.pop("tid_v2", None)
    # Publicação agendada que ainda não aconteceu: mantém o horário
    dtime = int(arc.get("dtime") or 0)
    if dtime and dtime > time.time() + 7200:
        body["dtime"] = dtime
    body["videos"] = [{"filename": v.get("filename"), "title": v.get("title") or "", "desc": v.get("desc") or "",
                       "cid": v.get("cid")} for v in data.get("videos") or []]
    if not body.get("aid") or not body["videos"]:
        raise RuntimeError("resposta da Bilibili sem aid ou sem as partes do vídeo")
    return body


def edit(jar: dict, bvid: str, title: str) -> None:
    csrf = jar.get("bili_jct") or ""
    if not csrf:
        raise RuntimeError("falta o cookie bili_jct no login da Bilibili")
    data = view(jar, bvid)
    body = payload(data, title)
    if DEBUG:
        arc = data.get("archive") or {}
        log("  archive:", json.dumps({k: (v if not isinstance(v, str) or len(v) < 60 else v[:60] + "…")
                                      for k, v in arc.items()}, ensure_ascii=False))
        log("  videos:", json.dumps(data.get("videos"), ensure_ascii=False)[:600])
        log("  envio:", json.dumps({k: v for k, v in body.items() if k != "desc"}, ensure_ascii=False)[:1500])
    res = request(jar, "https://member.bilibili.com/x/vu/web/edit?csrf=" + urllib.parse.quote(csrf), body)
    if res.get("code") == 266008:
        # "当前版本不支持编辑": vídeo enviado pela API do cliente (envios antigos); só edita pela mesma API
        token = access_token()
        if not token:
            raise RuntimeError("266008: vídeo enviado pelo cliente e o login não tem access_token")
        res = request(jar, "https://member.bilibili.com/x/vu/client/edit?" + urllib.parse.urlencode({"access_key": token}),
                      body)
    if res.get("code") != 0:
        if DEBUG:
            log("  resposta:", json.dumps(res, ensure_ascii=False)[:500])
        raise RuntimeError(f"{res.get('code')} {res.get('message')}")


def access_token() -> str:
    """access_token do login do biliup (token_info em BILIBILI_COOKIES_JSON), usado pela API do cliente."""
    raw = os.environ.get("BILIBILI_COOKIES_JSON", "").strip()
    if not raw:
        return ""
    if not raw.startswith("{"):
        raw = base64.b64decode(raw).decode("utf-8")
    return str((json.loads(raw).get("token_info") or {}).get("access_token") or "")


def summary(lines: list[str]) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")


def main() -> int:
    jar = bili_list.cookies()
    plan = []
    for arc in bili_list.archives(jar):
        old = str(arc.get("title") or "")
        new = game_prefix.apply(old)
        if arc.get("bvid") and new != old:
            plan.append((arc["bvid"], old, new))
    if LIMIT:
        plan = plan[:LIMIT]
    log(f"{len(plan)} título(s) para trocar{' (simulação, nada foi alterado)' if DRY_RUN else ''}")
    rows = ["| BV | Antes | Depois | Resultado |", "|---|---|---|---|"]
    ok = fail = 0
    for n, (bv, old, new) in enumerate(plan, 1):
        result = "simulação"
        if not DRY_RUN:
            try:
                edit(jar, bv, new)
                result, ok = "ok", ok + 1
            except Exception as e:  # noqa: BLE001
                result, fail = f"erro: {e}", fail + 1
            time.sleep(PAUSE)
        log(f"[{n}/{len(plan)}] {bv}: {old!r} -> {new!r} ({result})")
        rows.append(f"| {bv} | {old.replace('|', '¦')} | {new.replace('|', '¦')} | {result} |")
    head = (f"### Prefixos: {len(plan)} título(s) (simulação)" if DRY_RUN
            else f"### Prefixos: {ok} trocado(s), {fail} com erro")
    summary([head, "", *rows])
    log(head)
    return 1 if fail and not ok else 0


if __name__ == "__main__":
    sys.exit(main())
