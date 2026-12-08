"""Procura VODs novos no seu canal da Twitch e põe cada um para analisar na página de Cortes.

Roda no começo do workflow "Cortes para Shorts" (de hora em hora), antes de decidir se há trabalho.
Só usa a biblioteca padrão do Python, para não precisar instalar nada quando não há VOD novo.

Configuração: o bloco "twitch_watch" de shorts/jobs.json, gravado pelo site:
  {"enabled": true, "channel": "seu_canal", "keep_days": 14, "since": "...", "options": {"count": 8, "min": 20, "max": 60}}

Precisa dos secrets TWITCH_CLIENT_ID e TWITCH_CLIENT_SECRET (os mesmos dos clipes do público).
"""

from __future__ import annotations

import json
import os
import random
import re
import string
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JOBS_REL = "shorts/jobs.json"
JOBS_PATH = ROOT / JOBS_REL
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
CHECK_EVERY = timedelta(minutes=int(os.environ.get("TWITCH_WATCH_EVERY_MIN", "40")))
MIN_VOD_SEC = int(os.environ.get("TWITCH_WATCH_MIN_MIN", "10")) * 60  # ignora VODs curtos (testes, quedas)


def log(*a):
    print(*a, flush=True)


def now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def load() -> dict:
    if not JOBS_PATH.exists():
        return {"items": []}
    data = json.loads(JOBS_PATH.read_text("utf-8"))
    data.setdefault("items", [])
    return data


def http_json(url: str, headers: dict | None = None, data: dict | None = None) -> dict:
    body = urllib.parse.urlencode(data).encode() if data is not None else None
    req = urllib.request.Request(url, data=body, headers=headers or {}, method="POST" if body else "GET")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def parse_duration(s: str) -> int:
    """'3h12m8s' -> segundos"""
    total = 0
    for n, unit in re.findall(r"(\d+)([hms])", s or ""):
        total += int(n) * {"h": 3600, "m": 60, "s": 1}[unit]
    return total


def new_id() -> str:
    t = int(time.time() * 1000)
    b36 = ""
    while t:
        t, r = divmod(t, 36)
        b36 = (string.digits + string.ascii_lowercase)[r] + b36
    return b36 + "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(4))


def find_new(cfg: dict, jobs: list) -> tuple[list[dict], dict]:
    cid = os.environ.get("TWITCH_CLIENT_ID", "").strip()
    secret = os.environ.get("TWITCH_CLIENT_SECRET", "").strip()
    if not cid or not secret:
        raise RuntimeError("Faltam os secrets TWITCH_CLIENT_ID e TWITCH_CLIENT_SECRET (veja \"VODs da Twitch\" no README).")
    tok = http_json("https://id.twitch.tv/oauth2/token",
                    data={"client_id": cid, "client_secret": secret, "grant_type": "client_credentials"})["access_token"]
    h = {"Client-Id": cid, "Authorization": f"Bearer {tok}"}
    login = cfg["channel"].strip().lower().lstrip("@")
    users = http_json(f"https://api.twitch.tv/helix/users?login={urllib.parse.quote(login)}", h).get("data") or []
    if not users:
        raise RuntimeError(f"Não achei o canal \"{login}\" na Twitch. Confira o nome (o que aparece em twitch.tv/nome).")
    user = users[0]
    vids = http_json(f"https://api.twitch.tv/helix/videos?user_id={user['id']}&type=archive&first=20", h).get("data") or []
    live = http_json(f"https://api.twitch.tv/helix/streams?user_id={user['id']}", h).get("data") or []
    live_stream = live[0]["id"] if live else None

    since = datetime.fromisoformat(cfg.get("since") or (now() - timedelta(days=3)).isoformat())
    seen = set(cfg.get("seen") or [])
    have = set()
    for j in jobs:
        m = re.search(r"twitch\.tv/videos/(\d+)", j.get("url") or "")
        if m:
            have.add(m.group(1))
    opts = cfg.get("options") or {}
    count = min(30, max(1, int(opts.get("count") or 8)))
    mn, mx = int(opts.get("min") or 20), int(opts.get("max") or 60)
    found, waiting_live = [], False
    for v in sorted(vids, key=lambda x: x.get("created_at") or ""):
        vid = str(v["id"])
        created = datetime.fromisoformat(v["created_at"].replace("Z", "+00:00"))
        if vid in seen or vid in have or created < since:
            continue
        if live_stream and str(v.get("stream_id")) == str(live_stream):
            waiting_live = True  # a live ainda está no ar: o VOD cresce até ela acabar
            continue
        dur = parse_duration(v.get("duration") or "")
        if dur < MIN_VOD_SEC:
            seen.add(vid)
            continue
        if (v.get("viewable") or "public") != "public":
            seen.add(vid)
            continue
        thumb = (v.get("thumbnail_url") or "").replace("%{width}", "320").replace("%{height}", "180")
        found.append({
            "id": new_id(), "url": f"https://www.twitch.tv/videos/{vid}", "status": "new",
            "options": {"count": count, "min": min(mn, mx), "max": max(mn, mx)},
            "created_at": now().isoformat(), "clips": [], "auto": "twitch",
            "vod_created_at": created.replace(microsecond=0).isoformat(),
            "yt": {"source": "twitch", "id": vid, "title": v.get("title") or "", "duration": dur, "thumb": thumb,
                   "channel": user.get("display_name") or login},
        })
        seen.add(vid)
    info = {"user_id": user["id"], "display_name": user.get("display_name") or login,
            "live": bool(live_stream), "waiting_live": waiting_live, "seen": sorted(seen)[-200:]}
    return found, info


def main() -> int:
    data = load()
    cfg = data.get("twitch_watch") or {}
    if not cfg.get("enabled") or not (cfg.get("channel") or "").strip():
        return 0
    last = cfg.get("checked_at")
    if last and not cfg.get("check_now") and now() - datetime.fromisoformat(last) < CHECK_EVERY:
        log(f"[twitch] verificado há pouco ({last}); pulando")
        return 0
    try:
        found, info = find_new(cfg, data["items"])
        err = None
    except Exception as e:  # noqa: BLE001
        log(f"[twitch] erro: {e}")
        found, info, err = [], {}, str(e)[:500]
    log(f"[twitch] {len(found)} VOD(s) novo(s)")

    if PUSH:
        git("config", "user.name", "github-actions[bot]")
        git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    for attempt in range(6):
        if PUSH:
            git("fetch", "--quiet", "origin", BRANCH)
            git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        data = load()
        cur = data.get("twitch_watch") or {}
        if not cur.get("enabled"):
            return 0
        urls = {j.get("url") for j in data["items"]}
        add = [j for j in found if j["url"] not in urls]
        data["items"].extend(add)
        cur.update(info)
        cur.update(checked_at=now().isoformat(), error=err, check_now=False)
        if add:
            cur["last_found"] = {"count": len(add), "at": now().isoformat()}
        data["twitch_watch"] = cur
        JOBS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")
        if not PUSH:
            return 0
        git("add", JOBS_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return 0
        msg = f"shorts: {len(add)} VOD(s) novo(s) da Twitch" if add else "shorts: verificar VODs da Twitch"
        git("commit", "--quiet", "-m", msg)
        if git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False).returncode == 0:
            return 0
        time.sleep(2 + attempt * 3)
    log("[twitch] não consegui gravar shorts/jobs.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
