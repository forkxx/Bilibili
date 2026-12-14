"""Lista dos vídeos que já estão na sua conta da Bilibili, para o site reconhecer o que já foi enviado.

Grava data/bilibili.json (só biblioteca padrão, roda antes de instalar qualquer coisa no workflow).
O site usa esse arquivo para marcar como "já está na Bilibili" os vídeos colados, os da lista de
espera e os da fila, inclusive os que você enviou por fora da Vitrine.

Atualiza quando:
  - a lista tem mais de BILI_LIST_HOURS horas (padrão 6);
  - entrou vídeo novo na lista de espera/fila depois da última atualização;
  - o workflow foi disparado à mão (BILI_LIST_FORCE=true, botão "Processar agora").

Formato:
  {
    "checked_at": "...", "count": 123,
    "videos": [{"bv": "BV...", "title": "...", "n": "<título normalizado>", "yt": ["<id>", ...], "ctime": 1700000000,
                "duration": 1250}]
  }
"""

from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIST_REL = "data/bilibili.json"
LIST_PATH = ROOT / LIST_REL
QUEUE_PATH = ROOT / "queue" / "queue.json"
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
TITLE_MAX = 80
PAGES = int(os.environ.get("BILI_INDEX_PAGES", "100"))
MAX_AGE = timedelta(hours=float(os.environ.get("BILI_LIST_HOURS", "6")))

YT_RE = re.compile(r"(?:youtu\.be/|youtube\.com/(?:watch\?(?:[^\s]*&)?v=|shorts/|live/|embed/))([\w-]{11})")


def log(*a):
    print(*a, flush=True)


def now() -> datetime:
    return datetime.now(timezone.utc)


def parse_dt(value) -> datetime | None:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def norm_title(t: str) -> str:
    """Igual ao run.norm_title e ao normTitle do site: sem espaços, pontuação e maiúsculas, até 80 caracteres."""
    return re.sub(r"[\W_]+", "", (t or "")[:TITLE_MAX].lower())


def cookies() -> dict:
    """Cookies do login da Bilibili, a partir dos mesmos secrets do envio."""
    raw = os.environ.get("BILIBILI_COOKIES_JSON", "").strip()
    if raw:
        if not raw.startswith("{"):
            raw = base64.b64decode(raw).decode("utf-8")
        data = json.loads(raw)
        got = {c["name"]: c["value"] for c in (data.get("cookie_info") or {}).get("cookies", [])}
        if got:
            return got
    sess = os.environ.get("BILIBILI_SESSDATA", "").strip()
    if sess:
        return {"SESSDATA": sess, "bili_jct": os.environ.get("BILIBILI_BILI_JCT", "").strip()}
    raise RuntimeError("Login da Bilibili não configurado (BILIBILI_COOKIES_JSON ou BILIBILI_SESSDATA)")


def archives(jar: dict, pages: int = PAGES, page_size: int = 20):
    """Envios da conta, do mais novo para o mais antigo (inclui os em análise e os recusados)."""
    cookie = "; ".join(f"{k}={v}" for k, v in jar.items())
    for pn in range(1, pages + 1):
        url = "https://member.bilibili.com/x/web/archives?" + urllib.parse.urlencode({"pn": pn, "ps": page_size})
        req = urllib.request.Request(url, headers={
            "User-Agent": "Mozilla/5.0", "Referer": "https://member.bilibili.com/", "Cookie": cookie,
        })
        with urllib.request.urlopen(req, timeout=20) as r:
            body = json.loads(r.read().decode("utf-8"))
        if body.get("code") not in (0, None):
            raise RuntimeError(f"Bilibili respondeu {body.get('code')}: {body.get('message')}")
        audits = (body.get("data") or {}).get("arc_audits") or []
        for a in audits:
            yield a.get("Archive") or {}
        if len(audits) < page_size:
            return
        time.sleep(0.3)


def build(jar: dict) -> list[dict]:
    out, seen = [], set()
    for arc in archives(jar):
        bv = arc.get("bvid") or ""
        if not bv or bv in seen:
            continue
        seen.add(bv)
        title = str(arc.get("title") or "")
        yt = list(dict.fromkeys(YT_RE.findall(f"{arc.get('source') or ''} {arc.get('desc') or ''}")))
        out.append({"bv": bv, "title": title[:120], "n": norm_title(title), "yt": yt,
                    "ctime": int(arc.get("ctime") or 0) or None, "duration": int(arc.get("duration") or 0) or None})
    return out


def needs_refresh(old: dict) -> str:
    """Motivo para atualizar agora ("" se não precisa)."""
    if os.environ.get("BILI_LIST_FORCE", "").lower() in ("1", "true", "yes"):
        return "pedido manual"
    checked = parse_dt(old.get("checked_at"))
    if not checked:
        return "primeira vez"
    if now() - checked > MAX_AGE:
        return f"mais de {MAX_AGE.total_seconds() / 3600:g}h"
    try:
        items = json.loads(QUEUE_PATH.read_text("utf-8")).get("items", [])
    except (OSError, ValueError):
        items = []
    if any((parse_dt(i.get("created_at")) or checked) > checked for i in items):
        return "vídeo novo na fila"
    return ""


def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def save(data: dict) -> None:
    text = json.dumps(data, ensure_ascii=False, indent=1) + "\n"
    if not PUSH:
        LIST_PATH.parent.mkdir(parents=True, exist_ok=True)
        LIST_PATH.write_text(text, "utf-8")
        return
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    for attempt in range(6):
        git("fetch", "--quiet", "origin")
        git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        LIST_PATH.parent.mkdir(parents=True, exist_ok=True)
        LIST_PATH.write_text(text, "utf-8")
        git("add", LIST_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return
        git("commit", "--quiet", "-m", f"bilibili: {data['count']} vídeo(s) na conta")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError(f"Não consegui gravar {LIST_REL} no repositório")


def main() -> int:
    try:
        old = json.loads(LIST_PATH.read_text("utf-8"))
    except (OSError, ValueError):
        old = {}
    why = needs_refresh(old)
    if not why:
        log(f"[bilibili] lista de vídeos atualizada em {old.get('checked_at')}; nada a fazer")
        return 0
    try:
        videos = build(cookies())
    except Exception as e:  # noqa: BLE001
        log(f"[bilibili] não consegui ler a lista de vídeos da conta: {e}")
        return 0  # não atrapalha o resto da fila
    log(f"[bilibili] {len(videos)} vídeo(s) na conta ({why})")
    save({"checked_at": now().replace(microsecond=0).isoformat(), "count": len(videos), "videos": videos})
    return 0


if __name__ == "__main__":
    sys.exit(main())
