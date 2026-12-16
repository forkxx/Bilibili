"""Coleta visualizações, curtidas e comentários de cada vídeo enviado, em todas as plataformas.

Grava stats/stats.json, lido pela página docs/stats.html (Desempenho). Roda uma vez por dia
pelo workflow .github/workflows/estatisticas.yml (ou pelo botão "Atualizar números" do site).

Formato:
  {
    "updated_at": "...",
    "videos": {
      "<id do item da fila>": {
        "title": "...", "yt_id": "...",
        "now":     {"youtube": {"views": 10, "likes": 2, "comments": 1, "url": "..."}, "bilibili": {...}, ...},
        "history": {"youtube": [["2026-12-06", 10], ...], ...}
      }
    },
    "reels": {"<job>/<clip>": {"title": "...", "now": {...}, "history": [...]}}
  }
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATS_REL = "stats/stats.json"
STATS_PATH = ROOT / STATS_REL
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
HISTORY_DAYS = 120

sys.path.insert(0, str(Path(__file__).resolve().parent))
import platforms  # noqa: E402
import run  # noqa: E402  (reaproveita yt-dlp, cookies e login da Bilibili)

UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36",
      "Referer": "https://www.bilibili.com/"}


def log(*a):
    print(*a, flush=True)


def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


# ---------------------------------------------------------------- coletores

def youtube_stats(ids: list[str]) -> dict[str, dict]:
    """Com YOUTUBE_API_KEY usa a Data API (50 por chamada); sem ela, lê pelo yt-dlp."""
    import requests

    out: dict[str, dict] = {}
    key = platforms.env("YOUTUBE_API_KEY")
    if key:
        for i in range(0, len(ids), 50):
            r = requests.get("https://www.googleapis.com/youtube/v3/videos",
                             params={"part": "statistics", "id": ",".join(ids[i:i + 50]), "key": key}, timeout=30)
            if not r.ok:
                log(f"YouTube Data API recusou ({r.status_code}); usando yt-dlp")
                break
            for v in r.json().get("items") or []:
                s = v.get("statistics") or {}
                out[v["id"]] = {"views": int(s.get("viewCount", 0)), "likes": int(s["likeCount"]) if "likeCount" in s else None,
                                "comments": int(s["commentCount"]) if "commentCount" in s else None}
    import yt_dlp

    opts = {**run.ydl_base_opts(), "quiet": True, "skip_download": True}
    for vid in [v for v in ids if v not in out]:
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=False)
            out[vid] = {"views": info.get("view_count"), "likes": info.get("like_count"),
                        "comments": info.get("comment_count")}
        except Exception as e:  # noqa: BLE001
            log(f"[youtube] {vid}: {e}")
        time.sleep(1)
    return out


def bili_cookies() -> dict:
    try:
        data = json.loads(Path(run.bilibili_cookie_file()).read_text("utf-8"))
        return {c["name"]: c["value"] for c in data.get("cookie_info", {}).get("cookies", [])}
    except Exception as e:  # noqa: BLE001
        log(f"[bilibili] sem login ({e}); tentando sem cookies")
        return {}


def bilibili_stats(bvid: str, cookies: dict) -> dict | None:
    import requests

    r = requests.get("https://api.bilibili.com/x/web-interface/view", params={"bvid": bvid},
                     cookies=cookies, headers=UA, timeout=30)
    d = r.json() if r.ok else {}
    if d.get("code") != 0:
        log(f"[bilibili] {bvid}: {d.get('message') or r.status_code}")
        return None
    s = (d.get("data") or {}).get("stat") or {}
    return {"views": s.get("view"), "likes": s.get("like"), "comments": s.get("reply"), "danmaku": s.get("danmaku")}


# ---------------------------------------------------------------- Creator Center (数据中心)
# Rotas não oficiais do painel da Bilibili (as mesmas que member.bilibili.com/platform/data-center usa).
# Precisam do login; se a Bilibili mudar alguma, a coleta só deixa esses números de fora.
MEMBER = "https://member.bilibili.com"
MEMBER_UA = {**UA, "Referer": "https://member.bilibili.com/platform/data-center"}

# Origem das views (page_source) -> nome no site
SOURCE_NAMES = {"search": "busca", "related_video": "vídeos relacionados", "tenma": "recomendação",
                "space": "página do canal", "dynamic": "feed (动态)", "other": "outros"}
DEVICE_NAMES = {"android": "Android", "ios": "iPhone", "pc": "computador", "h5": "navegador do celular", "out": "fora da Bilibili"}


def member_get(path: str, cookies: dict, params: dict | None = None) -> dict | None:
    import requests

    try:
        r = requests.get(MEMBER + path, params=params or {}, cookies=cookies, headers=MEMBER_UA, timeout=30)
        d = r.json() if r.ok else {}
    except Exception as e:  # noqa: BLE001
        log(f"[creator] {path}: {e}")
        return None
    if d.get("code") != 0:
        log(f"[creator] {path}: {d.get('message') or r.status_code}")
        return None
    return d.get("data")


def ratio(v) -> float | None:
    """O Creator Center manda proporções em 1/10000 (9695 -> 96,95%)."""
    try:
        return round(float(v) / 100, 2) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def num(v) -> float | None:
    try:
        return float(v) if v not in (None, "") else None
    except (TypeError, ValueError):
        return None


def creator_sources(cookies: dict) -> dict | None:
    """De onde vêm as views do canal todo (a Bilibili não separa por vídeo)."""
    d = member_get("/x/web/data/playsource", cookies)
    if not d:
        return None
    page = {k: int(v or 0) for k, v in (d.get("page_source") or {}).items() if isinstance(v, (int, float, str)) and str(v).isdigit()}
    dev = {k: int(v or 0) for k, v in (d.get("play_proportion") or {}).items() if isinstance(v, (int, float, str)) and str(v).isdigit()}
    if not any(page.values()) and not any(dev.values()):
        return None
    return {"at": run.now_iso(), "sources": page, "devices": dev, "names": {**SOURCE_NAMES, **DEVICE_NAMES}}


def creator_video(bvid: str, cookies: dict, diag: dict) -> dict | None:
    """Quanto do vídeo assistem e quem assiste (seguidores x visitantes), pelo Creator Center."""
    d = member_get("/x/web/data/archive", cookies, {"bvid": bvid}) or {}
    play = d.get("play") or {}
    group = d.get("group") or {}
    st = (diag.get(bvid) or {})
    out = {
        "completion": ratio(play.get("rate")) if play.get("rate") is not None else ratio(st.get("full_play_ratio")),
        "avg_watch": num(play.get("avg_duration")),
        "fan_plays": num(group.get("fans")),
        "guest_plays": num(group.get("guest")),
        "exit_3s": ratio(st.get("tm_rate")) if st.get("tm_rate") is not None else None,
        "exit_3s_peers": ratio(st.get("tm_rate_med")) if st.get("tm_rate_med") is not None else None,
    }
    out = {k: v for k, v in out.items() if v is not None}
    return {**out, "at": run.now_iso()} if out else None


def creator_diagnose(cookies: dict) -> dict:
    """Diagnóstico dos últimos vídeos (taxa de conclusão, saída nos 3 primeiros segundos), por BV."""
    d = member_get("/x/web/data/archive_diagnose/compare", cookies, {"size": 30}) or {}
    out = {}
    for it in d.get("list") or []:
        if isinstance(it, dict) and it.get("bvid"):
            out[it["bvid"]] = {**(it.get("stat") or {}), **{k: v for k, v in it.items() if k.endswith(("_rate", "_ratio", "_med"))}}
    return out


# ---------------------------------------------------------------- main

def push_history(hist: list, value) -> list:
    if value is None:
        return hist
    hist = [h for h in hist if h[0] != today()] + [[today(), value]]
    return hist[-HISTORY_DAYS:]


def collect() -> dict:
    old = json.loads(STATS_PATH.read_text("utf-8")) if STATS_PATH.exists() else {}
    videos_old = old.get("videos") or {}
    reels_old = old.get("reels") or {}
    queue = run.load_queue()["items"]
    done = [i for i in queue if i.get("status") == "done" or any((t or {}).get("status") == "done"
                                                                  for t in (i.get("targets") or {}).values())]
    yt_ids = [(i.get("yt") or {}).get("id") or run_youtube_id(i.get("url", "")) for i in done]
    yt = youtube_stats([v for v in yt_ids if v])

    cookies = bili_cookies() if any(i.get("status") == "done" for i in done) else {}
    cookie_file = None
    videos: dict = {}
    # Cada BV conta para um vídeo só. Partidas da mesma série têm o mesmo título na Bilibili e já
    # acabaram com o mesmo BV em dois ou três itens, somando as views da Bilibili várias vezes.
    # Fica com o BV quem subiu pela Vitrine (o mais antigo primeiro); "marcado como enviado" vem depois.
    owner: dict[str, str] = {}
    for i in sorted((i for i in done if i.get("bvid")),
                    key=lambda i: (bool(i.get("sent_outside")), i.get("uploaded_at") or i.get("updated_at") or "")):
        owner.setdefault(i["bvid"], i["id"])
    diag = creator_diagnose(cookies) if cookies else {}
    for item, yt_id in zip(done, yt_ids):
        prev = videos_old.get(item["id"]) or {}
        now: dict = {}
        if yt_id and yt_id in yt:
            now["youtube"] = {**yt[yt_id], "url": f"https://www.youtube.com/watch?v={yt_id}"}
        if item.get("status") == "done":
            bvid = item.get("bvid") or prev.get("bvid")
            if bvid and owner.setdefault(bvid, item["id"]) != item["id"]:
                log(f"[bilibili] {item['id']}: {bvid} é de {owner[bvid]}, ignorando aqui")
                bvid = None
                prev = {k: v for k, v in prev.items() if k not in ("bvid", "bili_data")}
                prev["now"] = {p: s for p, s in (prev.get("now") or {}).items() if p != "bilibili"}
                prev["history"] = {p: h for p, h in (prev.get("history") or {}).items() if p != "bilibili"}
            if not bvid:
                try:
                    cookie_file = cookie_file or run.bilibili_cookie_file()
                    bvid = run.find_bvid(cookie_file, item.get("title") or "", exclude=set(owner))
                    if bvid:
                        owner[bvid] = item["id"]
                    if bvid and PUSH:
                        run.update_item(item["id"], bvid=bvid)  # o card da fila passa a ter o link
                except Exception as e:  # noqa: BLE001
                    log(f"[bilibili] não achei o BV de {item['id']}: {e}")
            if bvid:
                s = bilibili_stats(bvid, cookies)
                if s:
                    now["bilibili"] = {**s, "url": f"https://www.bilibili.com/video/{bvid}"}
                prev["bvid"] = bvid
                if cookies:
                    cd = creator_video(bvid, cookies, diag)
                    if cd:
                        prev["bili_data"] = cd
        for p, t in (item.get("targets") or {}).items():
            if (t or {}).get("status") != "done" or not t.get("id"):
                continue
            try:
                s = platforms.dailymotion_stats(t["id"]) if p == "dailymotion" else platforms.facebook_stats(t["id"]) if p == "facebook" else None
            except Exception as e:  # noqa: BLE001
                log(f"[{p}] {t['id']}: {e}")
                s = None
            if s:
                now[p] = {**s, "url": t.get("url")}
        history = prev.get("history") or {}
        for p, s in now.items():
            history[p] = push_history(history.get(p) or [], s.get("views"))
        # Plataforma que falhou hoje: mantém o último número conhecido
        for p, s in (prev.get("now") or {}).items():
            now.setdefault(p, {**s, "stale": True})
        videos[item["id"]] = {
            "title": (item.get("yt") or {}).get("title") or item.get("title") or item.get("url"),
            "yt_id": yt_id, "bvid": bvid if item.get("status") == "done" else prev.get("bvid") or item.get("bvid"),
            "uploaded_at": item.get("uploaded_at"), "now": now, "history": history,
            "duration": (item.get("yt") or {}).get("duration") or prev.get("duration"),
            **({"bili_data": prev["bili_data"]} if prev.get("bili_data") else {}),
        }

    # Reels dos cortes
    reels: dict = {}
    jobs_path = ROOT / "shorts" / "jobs.json"
    jobs = json.loads(jobs_path.read_text("utf-8")).get("items", []) if jobs_path.exists() else []
    for job in jobs:
        for c in job.get("clips") or []:
            r = c.get("fb_reel") or {}
            if r.get("status") != "done" or not r.get("id"):
                continue
            key = f"{job['id']}/{c['id']}"
            prev = reels_old.get(key) or {}
            try:
                s = platforms.facebook_stats(r["id"], reel=True)
            except Exception as e:  # noqa: BLE001
                log(f"[reel] {key}: {e}")
                s = None
            now = {**s, "url": r.get("url")} if s else {**(prev.get("now") or {}), "stale": True}
            reels[key] = {"title": c.get("title") or (job.get("yt") or {}).get("title"), "video": (job.get("yt") or {}).get("title"),
                          "now": now, "history": push_history(prev.get("history") or [], (s or {}).get("views"))}
    out = {"updated_at": run.now_iso(), "videos": videos, "reels": reels}
    src = creator_sources(cookies) if cookies else None
    if src or old.get("bili_sources"):
        out["bili_sources"] = src or {**old["bili_sources"], "stale": True}
    return out


def run_youtube_id(url: str) -> str | None:
    import re

    m = re.search(r"(?:v=|youtu\.be/|shorts/|live/|embed/)([\w-]{11})", url or "")
    return m.group(1) if m else None


def main() -> int:
    run.WORK.mkdir(parents=True, exist_ok=True)
    if PUSH:
        git("config", "user.name", "github-actions[bot]")
        git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    try:
        data = collect()
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        return 1
    for attempt in range(6):
        if PUSH:
            git("fetch", "--quiet", "origin", BRANCH)
            git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        STATS_PATH.parent.mkdir(parents=True, exist_ok=True)
        STATS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", "utf-8")
        if not PUSH:
            log(STATS_PATH.read_text("utf-8")[:2000])
            return 0
        git("add", STATS_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return 0
        git("commit", "--quiet", "-m", "estatísticas: atualizar números")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            log(f"ok: {len(data['videos'])} vídeos, {len(data['reels'])} reels")
            return 0
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    return 1


if __name__ == "__main__":
    sys.exit(main())
