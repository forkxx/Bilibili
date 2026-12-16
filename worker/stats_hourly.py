"""Coleta leve de hora em hora: só as visualizações no YouTube e na Bilibili de cada vídeo enviado.

Serve ao relatório "Ganhando views agora" da página Desempenho (1 h / 12 h / 24 h). Roda pelo workflow
.github/workflows/views-hora.yml, que fica acordado ~5 h chamando este script uma vez por hora e depois
dispara a si mesmo de novo (o cron do GitHub sozinho atrasa horas).

Para não encher a main de commits, grava hourly.json numa branch própria ("views-hora"), sempre
substituída por um único commit sem histórico (igual ao progress.json da branch "status").

Custo: YouTube Data API = 1 unidade a cada 50 vídeos por coleta (~24 unidades/dia, de 10.000 grátis).
Sem YOUTUBE_API_KEY cai no yt-dlp, como a coleta diária. Bilibili = 1 pedido público por vídeo.

Formato:
  {
    "updated_at": "...",
    "meta":  {"<id>": {"title": "...", "yt_id": "...", "bvid": "..."}},
    "snaps": [{"t": "2026-12-14T15:07:00+00:00", "v": {"<id>": [views_youtube, views_bilibili]}}, ...]
  }
Um valor null significa que a plataforma não respondeu (ou o vídeo não está nela).
"""

from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import run  # noqa: E402
import stats  # noqa: E402

BRANCH = "views-hora"
FILE = "hourly.json"
KEEP_HOURS = 50  # um pouco mais de 24 h, para a janela de 24 h achar sempre um ponto de partida
REPO = os.environ.get("GITHUB_REPOSITORY", "")
TOKEN = os.environ.get("GITHUB_TOKEN", "")
PUSH = os.environ.get("NO_PUSH") != "1" and bool(REPO and TOKEN)
log = stats.log


def api(method: str, path: str, body: dict | None = None):
    import requests

    return requests.request(method, f"https://api.github.com/repos/{REPO}{path}", json=body, timeout=30,
                            headers={"Authorization": f"Bearer {TOKEN}", "Accept": "application/vnd.github+json"})


def load_old() -> dict:
    if not PUSH:
        p = run.WORK / FILE
        return json.loads(p.read_text("utf-8")) if p.exists() else {}
    r = api("GET", f"/contents/{FILE}?ref={BRANCH}")
    if r.status_code == 404:
        return {}
    r.raise_for_status()
    import base64

    return json.loads(base64.b64decode(r.json()["content"]).decode("utf-8"))


def save(data: dict) -> None:
    text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    if not PUSH:
        (run.WORK / FILE).write_text(text, "utf-8")
        log(text[:1500])
        return
    tree = api("POST", "/git/trees", {"tree": [{"path": FILE, "mode": "100644", "type": "blob", "content": text}]})
    tree.raise_for_status()
    commit = api("POST", "/git/commits", {"message": "views de hora em hora", "tree": tree.json()["sha"], "parents": []})
    commit.raise_for_status()
    sha = commit.json()["sha"]
    r = api("PATCH", f"/git/refs/heads/{BRANCH}", {"sha": sha, "force": True})
    if r.status_code in (404, 422):
        r = api("POST", "/git/refs", {"ref": f"refs/heads/{BRANCH}", "sha": sha})
    r.raise_for_status()


def videos() -> dict[str, dict]:
    """Vídeos já enviados: os da página Desempenho mais os que acabaram de subir (ainda fora dela)."""
    out: dict[str, dict] = {}
    if stats.STATS_PATH.exists():
        for vid, v in (json.loads(stats.STATS_PATH.read_text("utf-8")).get("videos") or {}).items():
            out[vid] = {"title": v.get("title"), "yt_id": v.get("yt_id"), "bvid": v.get("bvid")}
    for i in run.load_queue()["items"]:
        if i.get("status") != "done":
            continue
        cur = out.setdefault(i["id"], {})
        cur["title"] = cur.get("title") or (i.get("yt") or {}).get("title") or i.get("title")
        cur["yt_id"] = cur.get("yt_id") or (i.get("yt") or {}).get("id") or stats.run_youtube_id(i.get("url", ""))
        cur["bvid"] = cur.get("bvid") or i.get("bvid")
    # Um BV conta para um vídeo só (partidas da mesma série podem ter caído no mesmo BV pelo título)
    seen: set[str] = set()
    for v in out.values():
        if v.get("bvid") in seen:
            v["bvid"] = None
        elif v.get("bvid"):
            seen.add(v["bvid"])
    return out


def main() -> int:
    run.WORK.mkdir(parents=True, exist_ok=True)
    meta = videos()
    yt = stats.youtube_stats([v["yt_id"] for v in meta.values() if v.get("yt_id")])
    cookies = stats.bili_cookies()
    point: dict[str, list] = {}
    for vid, m in meta.items():
        y = (yt.get(m.get("yt_id")) or {}).get("views") if m.get("yt_id") else None
        b = None
        if m.get("bvid"):
            try:
                b = (stats.bilibili_stats(m["bvid"], cookies) or {}).get("views")
            except Exception as e:  # noqa: BLE001
                log(f"[bilibili] {m['bvid']}: {e}")
            time.sleep(0.3)
        if y is not None or b is not None:
            point[vid] = [y, b]
    if not point:
        log("nenhum número coletado; nada gravado")
        return 1

    now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    old = load_old()
    limit = now - timedelta(hours=KEEP_HOURS)
    snaps = [s for s in old.get("snaps") or [] if datetime.fromisoformat(s["t"]) >= limit and s["t"] != now.isoformat()]
    snaps.append({"t": now.isoformat(), "v": point})
    data = {"updated_at": run.now_iso(), "meta": meta, "snaps": snaps}
    save(data)
    log(f"ok: {len(point)} vídeos, {len(snaps)} coletas guardadas")
    return 0


if __name__ == "__main__":
    sys.exit(main())
