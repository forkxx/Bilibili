"""Últimos vídeos publicados no seu canal do YouTube, para a lista "Últimos vídeos do canal" do site.

Grava data/youtube.json (só biblioteca padrão, roda antes de instalar qualquer coisa no workflow).
Lê o feed RSS público do canal (os 15 vídeos mais recentes, sem chave de API nem cookies).
Marca Shorts e VODs de transmissão ao vivo (que o site não mostra na lista) pelos feeds das playlists
automáticas do canal (UUSH... = Shorts, UULV... = lives); se o feed das lives falhar, confere a página
do vídeo ("isLiveContent"). O que já foi conferido fica guardado e não é baixado de novo.

Canal: variável YOUTUBE_CHANNEL_ID (UC...); sem ela, usa o canal que mais aparece nos links
"youtube.com/channel/UC..." das descrições dos vídeos da fila (ou o último canal usado).

Grava quando a lista mudou (vídeo novo, título novo) ou quando a última conferência tem mais de
YT_RECENT_HOURS horas (padrão 6), para não criar um commit a cada execução.

YT_RECENT_FORCE=1 (botão "Atualizar" da lista no site): grava sempre (o site espera o "checked_at" novo) e
confere de novo na página de cada vídeo se ele foi live, sem confiar no que ficou guardado.

Formato:
  {
    "checked_at": "...", "channel_id": "UC...", "channel": "Nome do canal",
    "videos": [{"id": "<id>", "title": "...", "published": "...", "short": false, "live": false}]
  }
"""

from __future__ import annotations

import collections
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_REL = "data/youtube.json"
DATA_PATH = ROOT / DATA_REL
QUEUE_PATH = ROOT / "queue" / "queue.json"
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
MAX_AGE = timedelta(hours=float(os.environ.get("YT_RECENT_HOURS", "6")))
FORCE = os.environ.get("YT_RECENT_FORCE", "").lower() in ("1", "true", "yes")

CH_RE = re.compile(r"youtube\.com/channel/(UC[\w-]{22})")
NS = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015",
      "media": "http://search.yahoo.com/mrss/"}
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36"}


def log(*a):
    print(*a, flush=True)


def now() -> datetime:
    return datetime.now(timezone.utc)


def parse_dt(value) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def channel_id(old: dict) -> str:
    env = (os.environ.get("YOUTUBE_CHANNEL_ID") or "").strip()
    if env:
        m = re.search(r"UC[\w-]{22}", env)
        if m:
            return m.group(0)
        log(f"[youtube] YOUTUBE_CHANNEL_ID não parece um ID de canal (UC...): {env!r}")
    try:
        items = json.loads(QUEUE_PATH.read_text("utf-8")).get("items", [])
    except (OSError, ValueError):
        items = []
    seen = collections.Counter()
    for i in items:
        for cid in set(CH_RE.findall((i.get("yt") or {}).get("description") or "")):
            seen[cid] += 1
    if seen:
        return seen.most_common(1)[0][0]
    return old.get("channel_id") or ""


def get(url: str, timeout: int = 30) -> bytes:
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        return r.read()


def playlist_ids(pid: str) -> set[str] | None:
    """IDs do feed de uma playlist (None se não deu para ler)."""
    try:
        root = ET.fromstring(get(f"https://www.youtube.com/feeds/videos.xml?playlist_id={pid}"))
    except Exception as e:  # noqa: BLE001
        log(f"[youtube] feed da playlist {pid} falhou: {e}")
        return None
    return {e.findtext("yt:videoId", "", NS) for e in root.findall("a:entry", NS)} - {""}


def page_is_live(vid: str) -> bool | None:
    """Confere na página do vídeo se ele foi uma transmissão ao vivo (None se não deu para saber)."""
    try:
        html = get(f"https://www.youtube.com/watch?v={vid}&hl=pt", timeout=20).decode("utf-8", "replace")
    except Exception:  # noqa: BLE001
        return None
    if '"isLiveContent":true' in html or '"liveBroadcastDetails"' in html:
        return True
    if '"isLiveContent":false' in html:
        return False
    return None


def mark_kinds(cid: str, videos: list[dict], old: dict, force: bool = False) -> None:
    """Preenche "short" e "live" de cada vídeo (Shorts e VODs de live não entram na lista do site).

    Com force, o que não aparece nos feeds é conferido de novo na página do vídeo (o feed das lives
    às vezes demora para incluir um VOD recente, e o "live": false guardado nunca mais mudaria)."""
    known = {v.get("id"): v for v in old.get("videos") or [] if "live" in v}
    tail = cid[2:]
    shorts = playlist_ids("UUSH" + tail)
    lives = playlist_ids("UULV" + tail)
    for v in videos:
        prev = known.get(v["id"], {})
        if shorts is not None and v["id"] in shorts:
            v["short"] = True
        elif prev.get("short"):
            v["short"] = True
        if lives is not None and v["id"] in lives:
            v["live"] = True
        elif force and not v.get("short"):
            live = page_is_live(v["id"])
            if live is not None:
                v["live"] = live
            elif prev.get("live") is not None:
                v["live"] = prev["live"]
            elif lives:
                v["live"] = False
        elif prev.get("live") is not None:
            v["live"] = prev["live"]
        elif lives is not None and lives:
            v["live"] = False  # o feed das lives respondeu e o vídeo não está nele
        else:
            live = page_is_live(v["id"])
            if live is not None:  # sem resposta: confere de novo na próxima execução
                v["live"] = live


def fetch_feed(cid: str) -> tuple[str, list[dict]]:
    url = f"https://www.youtube.com/feeds/videos.xml?channel_id={cid}"
    last = None
    for attempt in range(4):
        try:
            root = ET.fromstring(get(url))
            break
        except Exception as e:  # noqa: BLE001  (o feed às vezes responde 404/500 por alguns segundos)
            last = e
            time.sleep(3 + attempt * 4)
    else:
        raise RuntimeError(f"feed do canal falhou: {last}")
    name = root.findtext("a:title", "", NS) or root.findtext("a:author/a:name", "", NS)
    videos = []
    for e in root.findall("a:entry", NS):
        vid = e.findtext("yt:videoId", "", NS)
        if not vid:
            continue
        link = (e.find("a:link", NS).get("href") if e.find("a:link", NS) is not None else "") or ""
        videos.append({
            "id": vid,
            "title": e.findtext("a:title", "", NS),
            "published": e.findtext("a:published", "", NS),
            "short": "/shorts/" in link,
        })
    videos.sort(key=lambda v: v["published"], reverse=True)
    return name, videos


def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def save(data: dict) -> None:
    text = json.dumps(data, ensure_ascii=False, indent=1) + "\n"
    if not PUSH:
        DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
        DATA_PATH.write_text(text, "utf-8")
        return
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
        git("commit", "--quiet", "-m", f"youtube: {len(data['videos'])} vídeo(s) recentes do canal")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError(f"Não consegui gravar {DATA_REL} no repositório")


def main() -> int:
    try:
        old = json.loads(DATA_PATH.read_text("utf-8"))
    except (OSError, ValueError):
        old = {}
    cid = channel_id(old)
    if not cid:
        log("[youtube] não sei qual é o seu canal: crie a variável YOUTUBE_CHANNEL_ID (UC...)")
        return 0
    try:
        name, videos = fetch_feed(cid)
    except Exception as e:  # noqa: BLE001
        log(f"[youtube] não consegui ler os últimos vídeos do canal {cid}: {e}")
        return 0  # não atrapalha o resto da fila
    mark_kinds(cid, videos, old, FORCE)
    checked = parse_dt(old.get("checked_at"))
    same = old.get("channel_id") == cid and old.get("videos") == videos
    if same and checked and now() - checked < MAX_AGE and not FORCE:
        log(f"[youtube] últimos vídeos do canal sem novidade (conferido em {old.get('checked_at')})")
        return 0
    log(f"[youtube] {len(videos)} vídeo(s) recentes de {name or cid}")
    save({"checked_at": now().replace(microsecond=0).isoformat(), "channel_id": cid, "channel": name, "videos": videos})
    return 0


if __name__ == "__main__":
    sys.exit(main())
