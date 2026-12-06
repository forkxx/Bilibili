"""Processa a fila em queue/queue.json.

Etapas por item (campo "status"):
  new        -> busca informações no YouTube (título, descrição, tags, thumb) -> draft
  draft      -> aguarda você revisar no site e clicar em "Aprovar"
  ready      -> baixa vídeo + thumb e envia para a Bilibili (respeitando o agendamento)
  uploading  -> em andamento
  done       -> enviado
  error      -> falhou (veja o campo "error"); no site, "Tentar de novo" volta para o status anterior

Roda no GitHub Actions (ou em um runner self-hosted). Cada alteração de status é
gravada de volta no repositório para o site mostrar o progresso.
"""

from __future__ import annotations

import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
QUEUE_REL = "queue/queue.json"
QUEUE_PATH = ROOT / QUEUE_REL

# Limites da Bilibili
TITLE_MAX = 80
DESC_MAX = 2000
TAG_MAX_COUNT = 12
TAG_MAX_LEN = 20
# dtime (publicação agendada) precisa estar entre 2h e 15 dias depois do envio
DTIME_MIN = timedelta(hours=2, minutes=15)  # margem para a duração do upload
DTIME_MAX = timedelta(days=15) - timedelta(hours=1)

# Tempo máximo de execução antes de parar de pegar novos itens (job do Actions = 6h)
TIME_BUDGET = timedelta(hours=float(os.environ.get("TIME_BUDGET_HOURS", "5")))
START = datetime.now(timezone.utc)

WORK = Path(os.environ.get("WORK_DIR") or tempfile.mkdtemp(prefix="yt2bili-"))
RUN_URL = os.environ.get("RUN_URL", "")


def log(*a):
    print(*a, flush=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


# ---------------------------------------------------------------- git / fila

def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def load_queue() -> dict:
    data = json.loads(QUEUE_PATH.read_text("utf-8"))
    data.setdefault("items", [])
    return data


def write_queue(data: dict) -> None:
    QUEUE_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")


def update_item(item_id: str, **fields) -> dict | None:
    """Aplica `fields` ao item na versão mais recente da fila e faz push.

    Sempre parte do estado remoto mais novo para não sobrescrever edições feitas
    pelo site enquanto o worker rodava.
    """
    fields["updated_at"] = now_iso()
    push = os.environ.get("NO_PUSH") != "1"
    for attempt in range(6):
        if push:
            git("fetch", "--quiet", "origin")
            git("reset", "--quiet", "--hard", "origin/" + os.environ.get("BRANCH", "main"))
        data = load_queue()
        item = next((i for i in data["items"] if i.get("id") == item_id), None)
        if item is None:
            log(f"Item {item_id} foi removido da fila; ignorando.")
            return None
        item.update(fields)
        write_queue(data)
        if not push:
            return item
        git("add", QUEUE_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return item
        git("commit", "--quiet", "-m", f"fila: {item_id} -> {item.get('status')}")
        r = git("push", "--quiet", "origin", "HEAD:" + os.environ.get("BRANCH", "main"), check=False)
        if r.returncode == 0:
            return item
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar a fila no repositório")


def current(item_id: str) -> dict | None:
    return next((i for i in load_queue()["items"] if i.get("id") == item_id), None)


# ---------------------------------------------------------------- utilidades

def clean_tags(tags) -> list[str]:
    out: list[str] = []
    for t in tags or []:
        t = str(t).replace(",", " ").strip()[:TAG_MAX_LEN]
        if t and t.lower() not in (x.lower() for x in out):
            out.append(t)
        if len(out) >= TAG_MAX_COUNT:
            break
    return out


def parse_dt(value: str | None) -> datetime | None:
    if not value:
        return None
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def ydl_base_opts() -> dict:
    opts: dict = {
        "noplaylist": True,
        "quiet": False,
        "no_warnings": False,
        "retries": 10,
        "fragment_retries": 10,
        "concurrent_fragment_downloads": 4,
    }
    cookies = os.environ.get("YOUTUBE_COOKIES", "").strip()
    if cookies:
        p = WORK / "yt-cookies.txt"
        p.write_text(cookies + "\n", "utf-8")
        opts["cookiefile"] = str(p)
    proxy = os.environ.get("YTDLP_PROXY", "").strip()
    if proxy:
        opts["proxy"] = proxy
    return opts


# ---------------------------------------------------------------- etapa 1: info

def fetch_info(item: dict) -> None:
    import yt_dlp

    log(f"[info] {item['id']} {item['url']}")
    with yt_dlp.YoutubeDL(ydl_base_opts()) as ydl:
        info = ydl.extract_info(item["url"], download=False)
    thumbs = sorted(
        (t for t in info.get("thumbnails") or [] if t.get("url")),
        key=lambda t: (t.get("preference") or 0, (t.get("width") or 0) * (t.get("height") or 0)),
    )
    yt = {
        "id": info.get("id"),
        "title": info.get("title") or "",
        "description": info.get("description") or "",
        "tags": info.get("tags") or [],
        "thumbnail": info.get("thumbnail") or (thumbs[-1]["url"] if thumbs else ""),
        "duration": info.get("duration"),
        "height": info.get("height"),
        "channel": info.get("channel") or info.get("uploader") or "",
        "upload_date": info.get("upload_date"),
    }
    cur = current(item["id"]) or item
    status = "ready" if cur.get("auto_approve") else "draft"
    fields = {"yt": yt, "status": status, "error": None}
    # Só preenche o que você ainda não editou
    if not cur.get("title"):
        fields["title"] = yt["title"][:TITLE_MAX]
    if not cur.get("desc"):
        fields["desc"] = yt["description"][:DESC_MAX]
    if not cur.get("tags"):
        fields["tags"] = clean_tags(yt["tags"])
    update_item(item["id"], **fields)


# ---------------------------------------------------------------- etapa 2: upload

def schedule_decision(item: dict) -> tuple[bool, int | None, str]:
    """Retorna (pode_enviar_agora, dtime, motivo)."""
    publish_at = parse_dt(item.get("publish_at"))
    if publish_at is None:
        return True, None, "publicação imediata"
    delta = publish_at - datetime.now(timezone.utc)
    if delta > DTIME_MAX:
        return False, None, f"agendado para {publish_at.isoformat()}; envio começa 15 dias antes"
    if delta >= DTIME_MIN:
        return True, int(publish_at.timestamp()), f"enviando com publicação agendada para {publish_at.isoformat()}"
    if delta > timedelta(0):
        # Menos de 2h: a Bilibili não aceita dtime tão próximo. Espera a hora e publica direto.
        return False, None, "faltam menos de 2h; vai publicar direto no horário"
    return True, None, "horário já passou; publicação imediata"


def download(item: dict, dest: Path) -> tuple[Path, Path | None]:
    import yt_dlp

    opts = ydl_base_opts()
    opts.update(
        {
            # Melhor vídeo + melhor áudio, sem limite de resolução/codec
            "format": "bv*+ba/b",
            "merge_output_format": "mkv",
            "outtmpl": {"default": str(dest / "video.%(ext)s"), "thumbnail": str(dest / "thumb.%(ext)s")},
            "writethumbnail": True,
            "postprocessors": [
                {"key": "FFmpegThumbnailsConvertor", "format": "jpg", "when": "before_dl"},
            ],
        }
    )
    log(f"[download] {item['url']}")
    with yt_dlp.YoutubeDL(opts) as ydl:
        ydl.download([item["url"]])
    videos = [
        Path(p)
        for p in glob.glob(str(dest / "video.*"))
        if not p.endswith((".part", ".ytdl", ".jpg", ".webp", ".png"))
    ]
    if not videos:
        raise RuntimeError("yt-dlp terminou mas o arquivo de vídeo não foi encontrado")
    thumbs = sorted(glob.glob(str(dest / "thumb.*")))
    return videos[0], Path(thumbs[0]) if thumbs else None


def prepare_cover(item: dict, yt_thumb: Path | None, dest: Path) -> str:
    cover = item.get("cover") or "youtube"
    if cover == "none":
        return ""
    if cover != "youtube":
        src = ROOT / cover
        if not src.is_file():
            raise RuntimeError(f"Thumb personalizada não encontrada: {cover}")
    else:
        if yt_thumb is None:
            log("Aviso: o YouTube não forneceu thumb; enviando sem capa (a Bilibili escolhe um frame).")
            return ""
        src = yt_thumb
    # A Bilibili limita o tamanho da capa; reencoda em JPEG se for grande ou não for JPEG.
    out = dest / "cover.jpg"
    if src.suffix.lower() in (".jpg", ".jpeg") and src.stat().st_size <= 2 * 1024 * 1024:
        shutil.copy(src, out)
    else:
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-q:v", "2", str(out)], check=True
        )
        if out.stat().st_size > 2 * 1024 * 1024:
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-vf",
                 "scale='min(1920,iw)':-2", "-q:v", "4", str(out)],
                check=True,
            )
    return str(out)


def bilibili_cookie_file() -> str:
    path = WORK / "bili-cookies.json"
    if path.exists():
        return str(path)
    raw = os.environ.get("BILIBILI_COOKIES_JSON", "").strip()
    if raw:
        if not raw.startswith("{"):
            import base64

            raw = base64.b64decode(raw).decode("utf-8")
        path.write_text(raw, "utf-8")
        return str(path)
    sess = os.environ.get("BILIBILI_SESSDATA", "").strip()
    jct = os.environ.get("BILIBILI_BILI_JCT", "").strip()
    if sess and jct:
        import stream_gears

        stream_gears.login_by_web_cookies(sess, jct, file=str(path))
        return str(path)
    raise RuntimeError(
        "Login da Bilibili não configurado: crie o secret BILIBILI_COOKIES_JSON "
        "(ou BILIBILI_SESSDATA + BILIBILI_BILI_JCT). Veja o README."
    )


def find_bvid(cookie_file: str, title: str) -> str | None:
    """Tenta achar o BV do vídeo recém-enviado pela lista de envios. Melhor esforço."""
    try:
        import requests

        data = json.loads(Path(cookie_file).read_text("utf-8"))
        cookies = {c["name"]: c["value"] for c in data.get("cookie_info", {}).get("cookies", [])}
        r = requests.get(
            "https://member.bilibili.com/x/web/archives",
            params={"pn": 1, "ps": 10},
            cookies=cookies,
            headers={"User-Agent": "Mozilla/5.0", "Referer": "https://member.bilibili.com/"},
            timeout=20,
        )
        for a in (r.json().get("data") or {}).get("arc_audits") or []:
            arc = a.get("Archive") or {}
            if arc.get("title") == title:
                return arc.get("bvid")
    except Exception as e:  # noqa: BLE001
        log(f"Não consegui descobrir o BV automaticamente: {e}")
    return None


def upload(item: dict, dtime: int | None) -> None:
    import stream_gears

    item_id = item["id"]
    dest = WORK / item_id
    dest.mkdir(parents=True, exist_ok=True)
    try:
        cookie_file = bilibili_cookie_file()
        update_item(item_id, status="uploading", error=None, step="baixando do YouTube", run_url=RUN_URL)
        video, yt_thumb = download(item, dest)
        log(f"Vídeo: {video} ({video.stat().st_size / 1e9:.2f} GB)")

        item = current(item_id) or item  # pega edições feitas enquanto baixava
        cover = prepare_cover(item, yt_thumb, dest)
        title = (item.get("title") or item.get("yt", {}).get("title") or "Sem título")[:TITLE_MAX]
        tags = clean_tags(item.get("tags")) or ["YouTube"]
        copyright = int(item.get("copyright") or 1)
        source = item.get("source") or (item["url"] if copyright == 2 else "")
        update_item(item_id, step="enviando para a Bilibili")

        kwargs = dict(
            video_path=[str(video)],
            cookie_file=cookie_file,
            title=title,
            tid=int(item.get("tid") or 171),
            tag=",".join(tags),
            copyright=copyright,
            source=source,
            desc=(item.get("desc") or "")[:DESC_MAX],
            dynamic=item.get("dynamic") or "",
            cover=cover,
            dtime=dtime,
            no_reprint=1 if item.get("no_reprint") else 0,
            up_close_reply=bool(item.get("close_reply")),
            up_close_danmu=bool(item.get("close_danmu")),
        )
        if item.get("tid_v2"):
            kwargs["tid_v2"] = int(item["tid_v2"])
        if os.environ.get("BILIBILI_SUBMIT"):
            kwargs["submit"] = os.environ["BILIBILI_SUBMIT"]
        log(f"[upload] {title!r} tid={kwargs['tid']} dtime={dtime} copyright={copyright}")
        stream_gears.upload(**kwargs)

        bvid = find_bvid(cookie_file, title)
        update_item(
            item_id,
            status="done",
            step=None,
            error=None,
            uploaded_at=now_iso(),
            bvid=bvid,
            scheduled_dtime=dtime,
        )
        log(f"[ok] {item_id} enviado" + (f" ({bvid})" if bvid else ""))
    finally:
        shutil.rmtree(dest, ignore_errors=True)


# ---------------------------------------------------------------- main

def main() -> int:
    WORK.mkdir(parents=True, exist_ok=True)
    if os.environ.get("NO_PUSH") != "1":
        git("config", "user.name", "github-actions[bot]")
        git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")

    failures = 0

    # 1) Buscar informações dos links novos
    for item in [i for i in load_queue()["items"] if i.get("status") == "new"]:
        try:
            fetch_info(item)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            update_item(item["id"], status="error", failed_status="new", error=str(e)[:1500], run_url=RUN_URL)

    # 2) Enviar os aprovados
    while datetime.now(timezone.utc) - START < TIME_BUDGET:
        candidates = []
        for item in load_queue()["items"]:
            if item.get("status") != "ready":
                continue
            ok, dtime, why = schedule_decision(item)
            log(f"[fila] {item['id']}: {why}")
            if ok:
                candidates.append((item, dtime))
            elif item.get("step") != why:
                update_item(item["id"], step=why)
        if not candidates:
            break
        item, dtime = candidates[0]
        try:
            upload(item, dtime)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            update_item(item["id"], status="error", failed_status="ready", step=None,
                        error=str(e)[:1500], run_url=RUN_URL)

    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
