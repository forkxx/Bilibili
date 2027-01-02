"""Shorts do seu canal do YouTube para importar na Bilibili (seção "Shorts do YouTube" da tela inicial).

Grava data/yt-shorts.json. Roda pelo workflow .github/workflows/yt-shorts.yml (uma vez por dia e pelo
botão "Atualizar" da seção no site).

A Bilibili não tem um envio separado para vídeos curtos: um vídeo vertical enviado pelo upload normal
entra no feed vertical do app (竖屏 / Story Mode). Então os Shorts usam a mesma fila e o mesmo envio dos
vídeos longos; o item da fila só ganha "kind": "short" (capa 16:9 montada a partir do quadro vertical).

1. Lista os Shorts do canal:
   - com YOUTUBE_API_KEY: playlist automática de Shorts do canal (UUSH...) + views/curtidas/duração;
   - sem ela: aba "Shorts" do canal pelo yt-dlp (views) e a página de cada Short novo (data e duração,
     guardadas em "cache" porque não mudam).
2. Marca "sent": true nos que já estão na fila da Vitrine ou na conta da Bilibili (data/bilibili.json),
   com o mesmo reconhecimento das Sugestões (link do YouTube, título ou título + duração). O site esconde
   esses, os que estão na fila e os que você tirou (data/yt-shorts-hidden.json).

Formato:
  {"checked_at": "...", "channel_id": "UC...", "channel": "...", "source": "api" | "yt-dlp", "total": 80,
   "videos": [{"id": "...", "title": "...", "published": "...", "duration": 42, "views": 1200,
               "likes": 80, "sent": false}]}
"""

from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import yt_suggest as ys  # noqa: E402  (catálogo, cookies do yt-dlp e "já está na Bilibili")
import yt_tabs  # noqa: E402

ROOT = ys.ROOT
DATA_REL = "data/yt-shorts.json"
DATA_PATH = ROOT / DATA_REL
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
SHORTS_MAX = int(os.environ.get("SHORTS_MAX", "1000"))  # Shorts lidos da aba do canal (yt-dlp)
DETAIL_MAX = int(os.environ.get("SHORTS_DETAIL_MAX", "150"))  # páginas de Short novas lidas por execução

log = ys.log


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def shorts_api(key: str, cid: str) -> tuple[str, list[dict]]:
    ids = ys.api_playlist(key, "UUSH" + cid[2:])
    if ids is None:
        raise RuntimeError("a Data API não listou a playlist de Shorts do canal")
    name, out = "", []
    for i in range(0, len(ids), 50):
        d = ys.get_json("https://www.googleapis.com/youtube/v3/videos", {
            "part": "snippet,statistics,contentDetails", "id": ",".join(ids[i:i + 50]), "key": key})
        for v in d.get("items") or []:
            sn, st = v.get("snippet") or {}, v.get("statistics") or {}
            name = name or sn.get("channelTitle", "")
            out.append({
                "id": v["id"], "title": sn.get("title", ""), "published": sn.get("publishedAt", ""),
                "duration": ys.iso_dur((v.get("contentDetails") or {}).get("duration")),
                "views": int(st.get("viewCount", 0)),
                "likes": int(st["likeCount"]) if "likeCount" in st else None,
            })
    return name, out


def shorts_ytdlp(cid: str, cache: dict) -> tuple[str, list[dict]]:
    import yt_dlp

    with yt_dlp.YoutubeDL({**ys.ydl_opts(), "extract_flat": "in_playlist", "playlistend": SHORTS_MAX}) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/channel/{cid}/shorts", download=False)
    name = info.get("channel") or info.get("uploader") or ""
    out = []
    for e in info.get("entries") or []:
        if not e or not e.get("id"):
            continue
        out.append({"id": e["id"], "title": e.get("title") or "", "views": int(e.get("view_count") or 0),
                    "duration": int(e.get("duration") or 0), "likes": None,
                    "published": datetime.fromtimestamp(e["timestamp"], timezone.utc).isoformat() if e.get("timestamp") else ""})
    try:  # o yt-dlp não lê as views dessa aba (vinham todas 0)
        views = {v["id"]: v["views"] for v in yt_tabs.tab(cid, "shorts", SHORTS_MAX) if v["views"] is not None}
        for v in out:
            v["views"] = views.get(v["id"], v["views"])
    except Exception as e:  # noqa: BLE001
        log(f"[shorts] views da aba: {e}")
    # A aba "Shorts" não traz data nem duração: lê a página de cada Short ainda não visto (não mudam)
    todo = [v for v in out if v["id"] not in cache and not (v["published"] and v["duration"])]
    fails = 0
    for v in todo[:DETAIL_MAX]:
        if fails >= 8:
            break  # o YouTube está recusando: segue com o que tem
        try:
            with yt_dlp.YoutubeDL(ys.ydl_opts()) as ydl:
                d = ydl.extract_info(f"https://www.youtube.com/shorts/{v['id']}", download=False)
        except Exception as e:  # noqa: BLE001
            fails += 1
            log(f"[shorts] {v['id']}: {e}")
            continue
        pub = ""
        if d.get("timestamp"):
            pub = datetime.fromtimestamp(d["timestamp"], timezone.utc).isoformat()
        elif len(d.get("upload_date") or "") == 8:
            u = d["upload_date"]
            pub = f"{u[:4]}-{u[4:6]}-{u[6:]}T12:00:00+00:00"
        cache[v["id"]] = {"published": pub, "duration": int(d.get("duration") or 0), "likes": d.get("like_count")}
        time.sleep(0.5)
    for v in out:
        c = cache.get(v["id"]) or {}
        v["published"] = v["published"] or c.get("published") or ""
        v["duration"] = v["duration"] or int(c.get("duration") or 0)
        if c.get("likes") is not None:
            v["likes"] = c["likes"]
    return name, out


def save(data: dict) -> None:
    text = json.dumps(data, ensure_ascii=False, indent=1) + "\n"
    if not PUSH:
        DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
        DATA_PATH.write_text(text, "utf-8")
        return
    git = ys.git
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    for attempt in range(6):
        git("fetch", "--quiet", "origin")
        git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
        DATA_PATH.write_text(text, "utf-8")
        git("add", DATA_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return
        free = sum(1 for v in data["videos"] if not v.get("sent"))
        git("commit", "--quiet", "-m", f"shorts: {len(data['videos'])} Short(s) no canal, {free} ainda fora da Bilibili")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError(f"Não consegui gravar {DATA_REL} no repositório")


def main() -> int:
    old = ys.read_json(DATA_PATH)
    cid = ys.channel_id()
    if not cid:
        log("[shorts] não sei qual é o seu canal: crie a variável YOUTUBE_CHANNEL_ID (UC...)")
        return 1
    key = (os.environ.get("YOUTUBE_API_KEY") or "").strip()
    cache = old.get("cache") or {}
    source = "api" if key else "yt-dlp"
    try:
        if not key:
            raise RuntimeError("sem YOUTUBE_API_KEY")
        name, videos = shorts_api(key, cid)
    except Exception as e:  # noqa: BLE001
        if key:
            log(f"[shorts] Data API falhou ({e}); usando yt-dlp")
        source = "yt-dlp"
        name, videos = shorts_ytdlp(cid, cache)

    # Shorts recentes que o feed do canal já marcou (data/youtube.json) e a aba ainda não mostrou
    have = {v["id"] for v in videos}
    for r in ys.read_json(ys.RECENT_PATH).get("videos") or []:
        if r.get("short") and r.get("id") and r["id"] not in have:
            videos.append({"id": r["id"], "title": r.get("title") or "", "published": r.get("published") or "",
                           "duration": 0, "views": 0, "likes": None})

    ids, titles, cores = ys.known_on_bilibili()
    for v in videos:
        v["sent"] = ys.is_known(v, ids, titles, cores)
    videos.sort(key=lambda v: v.get("published") or "", reverse=True)
    free = sum(1 for v in videos if not v["sent"])
    log(f"[shorts] {len(videos)} Short(s) no canal (fonte: {source}); {len(videos) - free} já na fila ou na Bilibili")

    keep = ("id", "title", "published", "duration", "views", "likes", "sent")
    out = [{k: v[k] for k in keep if v.get(k) is not None} for v in videos]
    limit = datetime.now(timezone.utc) - timedelta(days=365)
    cache = {k: c for k, c in cache.items() if k in have or (ys.parse_dt(c.get("published")) or limit) > limit}
    save({"checked_at": now_iso(), "channel_id": cid, "channel": name or old.get("channel") or "",
          "source": source, "total": len(out), "videos": out, **({"cache": cache} if cache else {})})
    return 0


if __name__ == "__main__":
    sys.exit(main())
