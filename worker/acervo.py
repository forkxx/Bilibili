"""Vídeos antigos do YouTube que viram corte sozinhos (Cortes > Acervo).

Roda no começo do workflow shorts.yml. Quando não há nada esperando análise, põe na fila um vídeo por dia do
acervo que worker/canal.py separou (canal.json, branch "canal"): primeiro os antigos que voltaram a crescer,
depois os mais vistos. A análise é a mesma das lives; daqui saem só os TOP melhores momentos de cada vídeo.

Ela usa o gráfico de "mais repetidas" do YouTube quando o vídeo tem um. O YouTube só cria esse gráfico em vídeos
com muito mais views que os deste canal (em 2/1/2027 nenhum dos cerca de 40 testados tinha), então na prática os
picos vêm do áudio, da fala e do chat da live.

Para de pôr vídeos novos enquanto houver MAX_OPEN do acervo sem revisar, para não empilhar trabalho.
shorts/jobs.json: "acervo": {"off": true, "now": true, "seen": [ids], "added_at": "...", "last": "título"}
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import twitch_watch as tw  # noqa: E402

EVERY = timedelta(hours=22)
MAX_OPEN = 2
TOP = 3
log = tw.log


def video_id(job: dict) -> str | None:
    m = re.search(r"(?:v=|youtu\.be/|/(?:shorts|live|embed)/)([\w-]{11})", job.get("url") or "")
    return m.group(1) if m else None


def choose(data: dict, archive: list[dict], now: datetime) -> dict | None:
    """O próximo vídeo do acervo, ou None se não é hora."""
    cfg, items = data.get("acervo") or {}, data.get("items") or []
    if cfg.get("off"):
        return None
    if any(j.get("status") in ("new", "analyzing") for j in items):
        return None  # as lives vêm antes: o VOD some da Twitch, o acervo não
    if not cfg.get("now"):
        if cfg.get("added_at") and now - datetime.fromisoformat(cfg["added_at"]) < EVERY:
            return None
        waiting = [j for j in items if j.get("auto") == "acervo"
                   and any(c.get("status") == "suggested" and not c.get("saved_at") for c in j.get("clips") or [])]
        if len(waiting) >= MAX_OPEN:
            return None
    used = set(cfg.get("seen") or []) | {video_id(j) for j in items}
    return next((v for v in archive if v["id"] not in used), None)


def archive_list() -> list[dict]:
    r = subprocess.run(["git", "fetch", "--quiet", "--depth", "1", "origin", "canal"], cwd=tw.ROOT, capture_output=True, text=True)
    if r.returncode:
        log("[acervo] o canal ainda não foi lido (workflow Estatísticas)")
        return []
    out = subprocess.run(["git", "show", "FETCH_HEAD:canal.json"], cwd=tw.ROOT, capture_output=True, text=True, check=True).stdout
    return json.loads(out).get("archive") or []


def main() -> int:
    if not choose(tw.load(), [{"id": "?"}], tw.now()):
        return 0  # desligado, cedo demais ou com fila: nem baixa a lista
    archive = archive_list()
    if tw.PUSH:
        tw.git("config", "user.name", "github-actions[bot]")
        tw.git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    for attempt in range(6):
        if tw.PUSH:
            tw.git("fetch", "--quiet", "origin", tw.BRANCH)
            tw.git("reset", "--quiet", "--hard", "origin/" + tw.BRANCH)
        data = tw.load()
        v = choose(data, archive, tw.now())
        if not v:
            return 0
        at = tw.now().isoformat()
        data["items"].append({
            "id": tw.new_id(), "url": f"https://www.youtube.com/watch?v={v['id']}", "status": "new", "auto": "acervo",
            "options": {"min": 20, "max": 60, "top": TOP}, "created_at": at, "clips": [],
            "yt": {"id": v["id"], "title": v["t"], "duration": v["d"]}})
        cfg = data.setdefault("acervo", {})
        cfg.pop("now", None)
        cfg.update(seen=[*(cfg.get("seen") or []), v["id"]], added_at=at, last=v["t"])
        tw.JOBS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")
        log(f"[acervo] {v['t']} ({v['v']} views) entrou na fila")
        if not tw.PUSH:
            return 0
        tw.git("add", tw.JOBS_REL)
        tw.git("commit", "--quiet", "-m", "shorts: 1 vídeo do acervo para analisar")
        if tw.git("push", "--quiet", "origin", "HEAD:" + tw.BRANCH, check=False).returncode == 0:
            return 0
        time.sleep(2 + attempt * 3)
    log("[acervo] não consegui gravar shorts/jobs.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
