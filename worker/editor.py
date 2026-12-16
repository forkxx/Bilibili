"""Editor de vídeos: recebe os materiais brutos enviados pelo site, mede cada um e gera os vídeos finais.

Arquivo de controle: editor/projects.json (editado pelo site em docs/editor.html).

Por projeto ("status"):
  draft      -> você ainda está adicionando os materiais
  analyze    -> pediu "Analisar e sugerir": o worker prepara os brutos que ainda faltam
  analyzing  -> em andamento
  ready      -> todos os brutos medidos; o site monta a sugestão de cortes com os dados de editor/analysis/
  error      -> falhou (veja "error")

Por bruto (project.clips[], campo "status"):
  uploading  -> o site está mandando os pedaços para a branch "editor-brutos"
  uploaded   -> todos os pedaços chegaram (ou é um link): falta o worker buscar
  ready      -> medido; arquivo original guardado na release "editor" (raw), prévia leve em proxy_url
  error      -> falhou

Render (project.render.status):
  requested  -> você clicou em "Gerar vídeos": o worker corta e monta o 1080p 16:9 e os 9:16 escolhidos
  rendering  -> em andamento
  done       -> pronto em project.render.outputs (MP4 na release "editor")
  error      -> falhou

Os pedaços enviados pelo navegador ficam só um tempo na branch "editor-brutos": depois que o worker guarda o
arquivo inteiro na release, a branch é apagada (quando nenhum outro envio está em andamento).

Medição (uma passada do ffmpeg por bruto, junto com a prévia de 480p):
  * volume do áudio a cada 0,5 s (dB)
  * mudança na imagem a cada 0,5 s (scene score do ffmpeg): batalha, câmera andando, telas trocando
  * imagem parada por 4 s ou mais (freezedetect): tela de carregamento, menu, pausa
"""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROJECTS_REL = "editor/projects.json"
PROJECTS_PATH = ROOT / PROJECTS_REL
ANALYSIS_REL = "editor/analysis"

TIME_BUDGET = timedelta(hours=float(os.environ.get("TIME_BUDGET_HOURS", "5")))
START = datetime.now(timezone.utc)
WORK = Path(os.environ.get("WORK_DIR") or tempfile.mkdtemp(prefix="editor-"))
RUN_URL = os.environ.get("RUN_URL", "")
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
REPO = os.environ.get("GITHUB_REPOSITORY", "")

RELEASE_TAG = "editor"
UPLOAD_BRANCH = "editor-brutos"
CHUNK_DIR = "brutos"
ASSET_PART = 1_900_000_000  # a release aceita até 2 GB por arquivo
KEEP_RAW_DAYS = int(os.environ.get("EDITOR_KEEP_RAW_DAYS", "30"))

STEP = 0.5  # resolução da medição, em segundos
FREEZE_SEC = 4
OUT_W, OUT_H = 1920, 1080
V_W, V_H = 1080, 1920
CRF = os.environ.get("EDITOR_CRF", "18")
PRESET = os.environ.get("EDITOR_PRESET", "fast")


def log(*a):
    print(*a, flush=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def out_of_time() -> bool:
    return datetime.now(timezone.utc) - START > TIME_BUDGET


# ---------------------------------------------------------------- git / arquivo de controle

def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def load() -> dict:
    if not PROJECTS_PATH.exists():
        return {"items": []}
    data = json.loads(PROJECTS_PATH.read_text("utf-8"))
    data.setdefault("items", [])
    return data


def save(data: dict) -> None:
    PROJECTS_PATH.parent.mkdir(parents=True, exist_ok=True)
    PROJECTS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")


def mutate(fn, message: str, files: dict[str, str | None] | None = None) -> dict:
    """Aplica fn(data) na versão mais nova de editor/projects.json e faz push.

    `files`: caminho relativo -> conteúdo (None apaga) gravados no mesmo commit.
    Sempre parte do estado remoto para não apagar edições feitas pelo site."""
    for attempt in range(6):
        if PUSH:
            git("fetch", "--quiet", "origin", BRANCH)
            git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        data = load()
        fn(data)
        save(data)
        paths = [PROJECTS_REL]
        for rel, content in (files or {}).items():
            p = ROOT / rel
            if content is None:
                if p.exists():
                    p.unlink()
                    paths.append(rel)
                continue
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content, "utf-8")
            paths.append(rel)
        if not PUSH:
            return data
        git("add", "-A", "--", *paths)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return data
        git("commit", "--quiet", "-m", f"editor: {message}")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return data
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar editor/projects.json no repositório")


def find(data: dict, pid: str) -> dict | None:
    return next((p for p in data["items"] if p.get("id") == pid), None)


def set_project(pid: str, message: str, files=None, **fields) -> dict | None:
    out = {}

    def fn(data):
        p = find(data, pid)
        if p is not None:
            p.update(fields)
            p["updated_at"] = now_iso()
            out["p"] = p
    mutate(fn, message, files)
    return out.get("p")


def set_clip(pid: str, cid: str, message: str, files=None, **fields) -> None:
    def fn(data):
        p = find(data, pid)
        for c in (p or {}).get("clips") or []:
            if c.get("id") == cid:
                c.update(fields)
    mutate(fn, message, files)


def set_render(pid: str, message: str, **fields) -> None:
    def fn(data):
        p = find(data, pid)
        if p is not None:
            p["render"] = {**(p.get("render") or {}), **fields}
    mutate(fn, message)


# ---------------------------------------------------------------- GitHub API

def api(method: str, path: str, **kw):
    import requests

    url = path if path.startswith("http") else f"https://api.github.com/repos/{REPO}{path}"
    headers = {"Authorization": f"Bearer {os.environ.get('GITHUB_TOKEN', '')}",
               "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
               **kw.pop("headers", {})}
    for attempt in range(4):
        try:
            r = requests.request(method, url, headers=headers, timeout=kw.pop("timeout", 900), **kw)
        except Exception:  # noqa: BLE001
            if attempt == 3 or "data" in kw:
                raise
            time.sleep(5 * (attempt + 1))
            continue
        if r.status_code >= 500 and attempt < 3 and "data" not in kw:
            time.sleep(5 * (attempt + 1))
            continue
        return r
    return r


def release() -> dict:
    r = api("GET", f"/releases/tags/{RELEASE_TAG}")
    if r.status_code == 404:
        r = api("POST", "/releases", json={
            "tag_name": RELEASE_TAG, "target_commitish": BRANCH, "name": "Editor de vídeos",
            "body": "Arquivos do editor de vídeos do site (docs/editor.html): brutos, prévias e vídeos prontos. "
                    "O site apaga os de cada projeto quando você exclui o projeto.",
            "prerelease": True, "make_latest": "false",
        })
    r.raise_for_status()
    return r.json()


def release_assets() -> list[dict]:
    rel = release()
    out, page = [], 1
    while True:
        r = api("GET", f"/releases/{rel['id']}/assets", params={"per_page": 100, "page": page})
        r.raise_for_status()
        got = r.json()
        out += got
        if len(got) < 100:
            return out
        page += 1


class _Range:
    """Pedaço de um arquivo, para mandar como corpo da requisição sem carregar tudo na memória."""

    def __init__(self, path: Path, start: int, length: int):
        self.fh = open(path, "rb")
        self.fh.seek(start)
        self.left = length
        self.length = length

    def __len__(self):
        return self.length

    def read(self, n=-1):
        if self.left <= 0:
            return b""
        n = self.left if n is None or n < 0 else min(n, self.left)
        b = self.fh.read(n)
        self.left -= len(b)
        return b

    def close(self):
        self.fh.close()


def upload_asset(path: Path, name: str, ctype: str = "application/octet-stream",
                 start: int = 0, length: int | None = None) -> dict:
    rel = release()
    for a in rel.get("assets", []):
        if a["name"] == name:
            api("DELETE", f"/releases/assets/{a['id']}")
    length = path.stat().st_size - start if length is None else length
    upload_url = rel["upload_url"].split("{")[0]
    for attempt in range(3):
        body = _Range(path, start, length)
        try:
            r = api("POST", upload_url, params={"name": name}, data=body,
                    headers={"Content-Type": ctype, "Content-Length": str(length)}, timeout=3600)
        finally:
            body.close()
        if r.ok:
            a = r.json()
            return {"id": a["id"], "url": a["browser_download_url"], "size": a.get("size")}
        log(f"[release] envio de {name} falhou ({r.status_code}): {r.text[:300]}")
        # um envio que caiu no meio pode deixar um arquivo "starter" com o mesmo nome
        for a in release().get("assets", []):
            if a["name"] == name:
                api("DELETE", f"/releases/assets/{a['id']}")
        time.sleep(10 * (attempt + 1))
    raise RuntimeError(f"Não consegui guardar {name} na release '{RELEASE_TAG}' ({r.status_code})")


def download_asset(asset: dict, dest, append: bool = False) -> None:
    import requests

    r = requests.get(f"https://api.github.com/repos/{REPO}/releases/assets/{asset['id']}",
                     headers={"Authorization": f"Bearer {os.environ.get('GITHUB_TOKEN', '')}",
                              "Accept": "application/octet-stream"}, stream=True, timeout=900)
    if not r.ok:  # repositório público: o link direto também serve
        r = requests.get(asset["url"], stream=True, timeout=900)
    r.raise_for_status()
    with open(dest, "ab" if append else "wb") as fh:
        for b in r.iter_content(1 << 20):
            fh.write(b)


def delete_assets(prefix: str, keep_suffix: tuple[str, ...] = ()) -> int:
    n = 0
    for a in release_assets():
        if a["name"].startswith(prefix) and not a["name"].endswith(keep_suffix):
            api("DELETE", f"/releases/assets/{a['id']}")
            n += 1
    return n


# ---------------------------------------------------------------- ffmpeg

def probe(path: Path) -> dict:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                        "format=duration:stream=codec_type,width,height,avg_frame_rate,r_frame_rate",
                        "-of", "json", str(path)], check=True, text=True, capture_output=True, timeout=300)
    info = json.loads(r.stdout)
    v = next((s for s in info.get("streams", []) if s.get("codec_type") == "video"), None)
    a = next((s for s in info.get("streams", []) if s.get("codec_type") == "audio"), None)
    if v is None:
        raise RuntimeError("O arquivo não tem vídeo (ou o formato não é reconhecido pelo ffmpeg).")

    def rate(s):
        try:
            n, d = (s or "0/1").split("/")
            return float(n) / float(d) if float(d) else 0.0
        except Exception:  # noqa: BLE001
            return 0.0
    fps = rate(v.get("avg_frame_rate")) or rate(v.get("r_frame_rate")) or 30.0
    return {"duration": float(info.get("format", {}).get("duration") or 0), "width": int(v.get("width") or 0),
            "height": int(v.get("height") or 0), "fps": round(fps, 3), "has_audio": a is not None}


def analyze_file(src: Path, meta: dict, work: Path) -> tuple[Path, Path, dict]:
    """Uma passada: prévia 480p (para o site) + medição de imagem + áudio mono 8 kHz para o volume."""
    proxy, poster, pcm, metaf = work / "previa.mp4", work / "poster.jpg", work / "audio.raw", work / "meta.txt"
    graph = (f"[0:v]split=2[p][m];[p]scale=-2:480,fps=30,format=yuv420p[pv];"
             f"[m]fps={1 / STEP:g},scale=160:-2,format=gray,select='gte(scene,0)',"
             f"freezedetect=n=-55dB:d={FREEZE_SEC},metadata=print:file={metaf.name},nullsink")
    cmd = ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(src)]
    if meta["has_audio"]:
        graph += ";[0:a]asplit=2[pa][aa]"
    cmd += ["-filter_complex", graph, "-map", "[pv]"]
    if meta["has_audio"]:
        cmd += ["-map", "[pa]"]
    cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "31", "-g", "30", "-c:a", "aac", "-b:a", "64k",
            "-ac", "2", "-movflags", "+faststart", str(proxy)]
    if meta["has_audio"]:
        cmd += ["-map", "[aa]", "-ac", "1", "-ar", "8000", "-f", "s16le", str(pcm)]
    log(f"[ffmpeg] medindo {src.name} ({meta['duration'] / 60:.1f} min)")
    subprocess.run(cmd, check=True, cwd=work)

    dur = meta["duration"]
    bins = max(1, int(math.ceil(dur / STEP)))
    # imagem: scene score e trechos parados
    motion = [0] * bins
    frozen, f_start, t = [], None, 0.0
    if metaf.exists():
        for line in metaf.read_text("utf-8", "replace").splitlines():
            m = re.search(r"pts_time:([\d.]+)", line)
            if m:
                t = float(m.group(1))
                continue
            if line.startswith("lavfi.scene_score="):
                i = min(bins - 1, int(t / STEP))
                motion[i] = max(motion[i], int(float(line.split("=")[1]) * 1000))
            elif line.startswith("lavfi.freezedetect.freeze_start="):
                f_start = float(line.split("=")[1])
            elif line.startswith("lavfi.freezedetect.freeze_end=") and f_start is not None:
                frozen.append([round(f_start, 1), round(float(line.split("=")[1]), 1)])
                f_start = None
    if f_start is not None:
        frozen.append([round(f_start, 1), round(dur, 1)])
    # áudio: dB por janela
    loud = [-90] * bins
    if pcm.exists() and pcm.stat().st_size:
        import numpy as np

        per = int(8000 * STEP)
        with open(pcm, "rb") as fh:
            i = 0
            while i < bins:
                buf = fh.read(per * 2 * 600)  # 600 janelas por vez
                if not buf:
                    break
                a = np.frombuffer(buf[: len(buf) // 2 * 2], dtype="<i2").astype(np.float32)
                n = len(a) // per
                if n == 0:
                    break
                rms = np.sqrt(np.mean(a[: n * per].reshape(n, per) ** 2, axis=1) + 1e-9)
                db = np.clip(20 * np.log10(rms / 32768.0), -90, 0).round().astype(int).tolist()
                for v in db:
                    if i < bins:
                        loud[i] = int(v)
                        i += 1
        pcm.unlink()
    # capa: um quadro do trecho mais movimentado e com mais som (fora das telas paradas)
    best, best_score = min(dur / 3, 5.0), -1e9
    for i in range(bins):
        tt = i * STEP
        if any(a <= tt <= b for a, b in frozen) or tt < 2 or tt > dur - 2:
            continue
        s = loud[i] + motion[i] / 20
        if s > best_score:
            best, best_score = tt, s
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-ss", f"{best:.2f}", "-i", str(src),
                    "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", str(poster)], check=False)
    analysis = {"step": STEP, "duration": round(dur, 2), "loud": loud, "motion": motion, "frozen": frozen}
    return proxy, poster, analysis


# ---------------------------------------------------------------- brutos

def fetch_chunks(pid: str, cid: str, dest: Path) -> None:
    """Junta os pedaços que o navegador mandou para a branch editor-brutos."""
    r = api("GET", f"/contents/{CHUNK_DIR}/{pid}/{cid}", params={"ref": UPLOAD_BRANCH})
    if r.status_code == 404:
        raise RuntimeError("Os pedaços do arquivo não estão mais no GitHub. Envie o arquivo de novo.")
    r.raise_for_status()
    parts = sorted((e for e in r.json() if e.get("type") == "file"), key=lambda e: e["name"])
    log(f"[brutos] juntando {len(parts)} pedaço(s)")
    with open(dest, "wb") as fh:
        for e in parts:
            for attempt in range(4):
                g = api("GET", f"/git/blobs/{e['sha']}", headers={"Accept": "application/vnd.github.raw"},
                        timeout=900)
                if g.ok:
                    fh.write(g.content)
                    break
                if attempt == 3:
                    g.raise_for_status()
                time.sleep(5 * (attempt + 1))


def fetch_link(url: str, work: Path) -> Path:
    """Bruto por link (Google Drive, YouTube não listado, VOD da Twitch, link direto de MP4…)."""
    import yt_dlp

    from ytdl import run_with_fallbacks

    opts: dict = {"noplaylist": True, "retries": 10, "fragment_retries": 10, "concurrent_fragment_downloads": 4,
                  "format": "bv*+ba/b", "merge_output_format": "mkv", "outtmpl": str(work / "link.%(ext)s"),
                  "noprogress": True}
    from ytcookies import to_netscape

    cookies = os.environ.get("YOUTUBE_COOKIES", "").strip()
    if cookies and re.search(r"youtu\.?be", url):
        p = work / "yt-cookies.txt"
        p.write_text(to_netscape(cookies), "utf-8")
        opts["cookiefile"] = str(p)

    def dl(o):
        with yt_dlp.YoutubeDL(o) as ydl:
            if ydl.download([url]):
                raise RuntimeError("yt-dlp não conseguiu baixar o link")
    run_with_fallbacks(opts, dl, log=log)
    got = [p for p in work.glob("link.*") if not p.name.endswith((".part", ".ytdl"))]
    if not got:
        raise RuntimeError("O download do link terminou, mas o arquivo não apareceu")
    return got[0]


def local_raw(pid: str, clip: dict, work: Path) -> Path:
    """Arquivo original no runner: das partes guardadas na release, dos pedaços da branch ou do link."""
    ext = (Path(clip.get("name") or "").suffix or ".mp4").lower()
    dest = work / f"bruto-{clip['id']}{ext}"
    if dest.exists():
        return dest
    if clip.get("raw"):
        log(f"[brutos] baixando {clip.get('name')} da release")
        for i, a in enumerate(clip["raw"]):
            download_asset(a, dest, append=i > 0)
        return dest
    if clip.get("source") == "link":
        got = fetch_link(clip["url"], work)
        dest = work / f"bruto-{clip['id']}{got.suffix}"
        got.rename(dest)
        return dest
    fetch_chunks(pid, clip["id"], dest)
    if clip.get("size") and dest.stat().st_size != int(clip["size"]):
        raise RuntimeError(f"O arquivo chegou incompleto ({dest.stat().st_size} de {clip['size']} bytes). "
                           "Envie de novo.")
    return dest


def store_raw(pid: str, cid: str, path: Path) -> list[dict]:
    size = path.stat().st_size
    parts, start, n = [], 0, 0
    while start < size:
        length = min(ASSET_PART, size - start)
        name = f"{pid}-{cid}-bruto{path.suffix}" + (f".parte{n + 1}" if size > ASSET_PART else "")
        log(f"[release] guardando {name} ({length / 1e9:.2f} GB)")
        parts.append(upload_asset(path, name, start=start, length=length))
        start += length
        n += 1
    return parts


def prepare_clip(project: dict, clip: dict) -> None:
    pid, cid = project["id"], clip["id"]
    work = WORK / pid / cid
    work.mkdir(parents=True, exist_ok=True)
    set_clip(pid, cid, f"{pid}/{cid} buscando", status="processing", step="Buscando o arquivo", error=None)
    src = local_raw(pid, clip, work)
    meta = probe(src)
    set_clip(pid, cid, f"{pid}/{cid} medindo", step=f"Medindo e preparando a prévia ({meta['duration'] / 60:.0f} min)")
    proxy, poster, analysis = analyze_file(src, meta, work)
    raw = clip.get("raw") or store_raw(pid, cid, src)
    prev = upload_asset(proxy, f"{pid}-{cid}-previa.mp4", "video/mp4")
    post = upload_asset(poster, f"{pid}-{cid}-capa.jpg", "image/jpeg") if poster.exists() else None
    rel = f"{ANALYSIS_REL}/{pid}-{cid}.json"
    set_clip(pid, cid, f"{pid}/{cid} pronto", files={rel: json.dumps(analysis, separators=(",", ":")) + "\n"},
             status="ready", step=None, error=None, raw=raw, proxy_url=prev["url"],
             poster_url=post["url"] if post else None, analysis=rel, **meta)
    # o render reaproveita o arquivo já baixado nesta execução
    keep = WORK / "cache"
    keep.mkdir(exist_ok=True)
    shutil.move(str(src), keep / src.name)
    shutil.rmtree(work, ignore_errors=True)


def cached_raw(pid: str, clip: dict) -> Path:
    for p in (WORK / "cache").glob(f"bruto-{clip['id']}.*"):
        return p
    work = WORK / "cache"
    work.mkdir(parents=True, exist_ok=True)
    return local_raw(pid, clip, work)


# ---------------------------------------------------------------- render

def out_fps(clips: list[dict]) -> int:
    f = max((float(c.get("fps") or 30) for c in clips), default=30)
    return 60 if f > 45 else 30


def encode_args(fps: int) -> list[str]:
    return ["-r", str(fps), "-c:v", "libx264", "-preset", PRESET, "-crf", CRF, "-pix_fmt", "yuv420p",
            "-g", str(fps * 2), "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"]


def cut(src: Path, clip: dict, start: float, end: float, vf: str, fps: int, out: Path) -> None:
    """Um trecho já no tamanho final, com fade curtinho no áudio para não estalar na emenda."""
    dur = max(0.2, end - start)
    fade = min(0.08, dur / 4)
    cmd = ["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(src)]
    if not clip.get("has_audio", True):
        cmd += ["-f", "lavfi", "-t", f"{dur:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
    af = f"aresample=48000,afade=t=in:d={fade:.2f},afade=t=out:st={max(0, dur - fade):.2f}:d={fade:.2f}"
    cmd += ["-filter_complex", f"[0:v]{vf},fps={fps},setsar=1[vo];[{1 if not clip.get('has_audio', True) else 0}:a]{af}[ao]",
            "-map", "[vo]", "-map", "[ao]", "-t", f"{dur:.3f}", *encode_args(fps), "-video_track_timescale", "90000",
            str(out)]
    subprocess.run(cmd, check=True)


H_FILTER = (f"scale={OUT_W}:{OUT_H}:force_original_aspect_ratio=decrease:flags=lanczos,"
            f"pad={OUT_W}:{OUT_H}:(ow-iw)/2:(oh-ih)/2:black")


def v_filter(framing: str, x: float, zoom: float = 1.0) -> str:
    x = min(1.0, max(0.0, float(x)))
    if framing == "crop":
        # recorte 9:16 do quadro, na posição escolhida (0 = esquerda, 1 = direita)
        return (f"scale=-2:{int(V_H * max(1.0, zoom))}:flags=lanczos,"
                f"crop={V_W}:{V_H}:'(iw-{V_W})*{x:.4f}':'(ih-{V_H})/2'")
    # vídeo inteiro no meio (ampliado se pedir) sobre ele mesmo desfocado
    fw = int(round(V_W * max(1.0, zoom) / 2) * 2)
    return (f"split=2[va][vb];[va]scale={V_W}:{V_H}:force_original_aspect_ratio=increase,crop={V_W}:{V_H},"
            f"boxblur=24:2,eq=brightness=-0.15[bg];[vb]scale={fw}:-2:flags=lanczos,crop='min(iw,{V_W})':ih:'(iw-min(iw,{V_W}))*{x:.4f}':0[fg];"
            f"[bg][fg]overlay=(W-w)/2:(H-h)/2")


def concat(parts: list[Path], out: Path) -> None:
    lst = out.with_suffix(".txt")
    lst.write_text("".join(f"file '{p.as_posix()}'\n" for p in parts), "utf-8")
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(lst),
                    "-c", "copy", "-movflags", "+faststart", str(out)], check=True)


def thumb_of(video: Path, at: float, out: Path) -> bool:
    r = subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-ss", f"{max(0, at):.2f}", "-i", str(video),
                        "-frames:v", "1", "-q:v", "2", str(out)], check=False)
    return r.returncode == 0 and out.exists()


def render(project: dict) -> None:
    pid = project["id"]
    clips = {c["id"]: c for c in project.get("clips") or [] if c.get("status") == "ready"}
    plan = project.get("plan") or {}
    want = (project.get("render") or {}).get("want") or {}
    h_segs = [s for s in (plan.get("h") or {}).get("segments") or [] if s.get("keep", True) and s.get("clip") in clips]
    v_list = [s for s in plan.get("v") or [] if s.get("keep", True) and s.get("clip") in clips]
    if want.get("v") is not None:
        v_list = [s for s in v_list if s.get("id") in set(want["v"])]
    do_h = want.get("h", True) and bool(h_segs)
    if not do_h and not v_list:
        raise RuntimeError("Nada para gerar: marque o vídeo horizontal ou pelo menos um Short.")
    work = WORK / pid / "render"
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True)
    fps = out_fps(list(clips.values()))
    old = (project.get("render") or {}).get("outputs") or {}
    outputs = {"h": old.get("h"), "v": list(old.get("v") or [])}
    stamp = datetime.now(timezone.utc).strftime("%H%M%S")

    if do_h:
        total = sum(float(s["end"]) - float(s["start"]) for s in h_segs)
        parts = []
        for i, s in enumerate(h_segs):
            set_render(pid, f"{pid} render h {i + 1}/{len(h_segs)}", status="rendering",
                       step=f"Vídeo 16:9: trecho {i + 1} de {len(h_segs)} ({total / 60:.0f} min no total)")
            c = clips[s["clip"]]
            out = work / f"h{i:04d}.mp4"
            cut(cached_raw(pid, c), c, float(s["start"]), float(s["end"]), H_FILTER, fps, out)
            parts.append(out)
        final = work / "horizontal.mp4"
        concat(parts, final)
        for p in parts:
            p.unlink(missing_ok=True)
        set_render(pid, f"{pid} render h envio", step="Guardando o vídeo 16:9")
        name = f"{pid}-final-16x9-{stamp}.mp4"
        a = upload_asset(final, name, "video/mp4")
        th = work / "horizontal.jpg"
        hook = next((float(s["end"]) - float(s["start"]) for s in h_segs[:1]), 0)
        t_url = upload_asset(th, f"{pid}-final-16x9-{stamp}.jpg", "image/jpeg")["url"] if thumb_of(final, min(hook / 2, 3) or 2, th) else None
        if outputs.get("h") and outputs["h"].get("name") != name:
            delete_named({outputs["h"].get("name"), outputs["h"].get("thumb_name")})
        outputs["h"] = {"url": a["url"], "name": name, "thumb_url": t_url, "thumb_name": f"{pid}-final-16x9-{stamp}.jpg",
                        "duration": round(probe(final)["duration"], 1), "size": final.stat().st_size, "at": now_iso()}
        final.unlink(missing_ok=True)
        set_render(pid, f"{pid} 16:9 pronto", outputs=outputs)

    for n, s in enumerate(v_list):
        set_render(pid, f"{pid} render v {n + 1}/{len(v_list)}", status="rendering",
                   step=f"Short {n + 1} de {len(v_list)} (9:16)")
        c = clips[s["clip"]]
        out = work / f"v-{s['id']}.mp4"
        cut(cached_raw(pid, c), c, float(s["start"]), float(s["end"]),
            v_filter(s.get("framing") or "blur", s.get("x", 0.5), float(s.get("zoom") or 1)), fps, out)
        name = f"{pid}-short-{s['id']}-{stamp}.mp4"
        a = upload_asset(out, name, "video/mp4")
        th = work / f"v-{s['id']}.jpg"
        t_name = f"{pid}-short-{s['id']}-{stamp}.jpg"
        t_url = upload_asset(th, t_name, "image/jpeg")["url"] if thumb_of(out, 1, th) else None
        prev = next((o for o in outputs["v"] if o.get("id") == s["id"]), None)
        if prev:
            delete_named({prev.get("name"), prev.get("thumb_name")})
            outputs["v"].remove(prev)
        outputs["v"].append({"id": s["id"], "url": a["url"], "name": name, "thumb_url": t_url, "thumb_name": t_name,
                             "title": s.get("title") or "", "duration": round(float(s["end"]) - float(s["start"]), 1),
                             "size": out.stat().st_size, "at": now_iso()})
        out.unlink(missing_ok=True)
        set_render(pid, f"{pid} short {s['id']} pronto", outputs=outputs)

    set_render(pid, f"{pid} render pronto", status="done", step=None, error=None, done_at=now_iso(),
               outputs=outputs, run_url=RUN_URL)
    shutil.rmtree(work, ignore_errors=True)


def delete_named(names: set) -> None:
    names = {n for n in names if n}
    if not names:
        return
    for a in release_assets():
        if a["name"] in names:
            api("DELETE", f"/releases/assets/{a['id']}")


# ---------------------------------------------------------------- limpeza

def cleanup_upload_branch() -> None:
    """Apaga a branch dos pedaços quando nenhum bruto depende mais dela."""
    data = load()
    waiting = any(c.get("status") in ("uploading", "uploaded", "processing") and c.get("source") != "link"
                  and not c.get("raw")
                  for p in data["items"] if not p.get("delete") for c in p.get("clips") or [])
    if waiting:
        return
    r = api("DELETE", f"/git/refs/heads/{UPLOAD_BRANCH}")
    if r.status_code == 204:
        log(f"[brutos] branch {UPLOAD_BRANCH} apagada (todos os brutos já estão na release)")


def delete_projects() -> None:
    for p in [x for x in load()["items"] if x.get("delete")]:
        pid = p["id"]
        n = delete_assets(f"{pid}-")
        log(f"[apagar] projeto {pid}: {n} arquivo(s) apagados da release")
        files = {c["analysis"]: None for c in p.get("clips") or [] if c.get("analysis")}
        mutate(lambda d: d.update(items=[x for x in d["items"] if x.get("id") != pid]), f"{pid} excluído", files)
    # brutos removidos de um projeto
    for p in load()["items"]:
        gone = [c for c in p.get("clips") or [] if c.get("remove")]
        for c in gone:
            delete_assets(f"{p['id']}-{c['id']}-")
        if gone:
            ids = {c["id"] for c in gone}

            def fn(d, pid=p["id"], ids=ids):
                x = find(d, pid)
                if x:
                    x["clips"] = [c for c in x.get("clips") or [] if c["id"] not in ids]
            mutate(fn, f"{p['id']} {len(gone)} bruto(s) removido(s)",
                   {c["analysis"]: None for c in gone if c.get("analysis")})


def expire_raws() -> None:
    """Brutos parados há muito tempo: apaga o original (fica a prévia e os vídeos prontos)."""
    limit = datetime.now(timezone.utc) - timedelta(days=KEEP_RAW_DAYS)
    for p in load()["items"]:
        try:
            last = datetime.fromisoformat(p.get("updated_at") or p.get("created_at"))
        except Exception:  # noqa: BLE001
            continue
        if last > limit:
            continue
        for c in p.get("clips") or []:
            if c.get("raw"):
                delete_named({a.get("url", "").rsplit("/", 1)[-1] for a in c["raw"]})
                set_clip(p["id"], c["id"], f"{p['id']}/{c['id']} bruto expirado", raw=None, raw_expired=True)


# ---------------------------------------------------------------- main

def main() -> int:
    WORK.mkdir(parents=True, exist_ok=True)
    if PUSH:
        git("config", "user.name", "github-actions[bot]")
        git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    failures = 0
    try:
        delete_projects()
    except Exception:  # noqa: BLE001
        traceback.print_exc()

    # 1) Preparar os brutos dos projetos que pediram análise
    for _round in range(20):
        p = next((x for x in load()["items"] if x.get("status") in ("analyze", "analyzing") and not x.get("delete")), None)
        if p is None or out_of_time():
            break
        pid = p["id"]
        set_project(pid, f"{pid} analisando", status="analyzing", error=None, run_url=RUN_URL,
                    step="Preparando os brutos")
        errors = []
        p = find(load(), pid) or p
        for c in [c for c in p.get("clips") or [] if c.get("status") in ("uploaded", "processing")
                  and not c.get("remove")]:
            if out_of_time():
                break
            try:
                prepare_clip(p, c)
            except Exception as e:  # noqa: BLE001
                traceback.print_exc()
                failures += 1
                errors.append(c.get("name") or c["id"])
                set_clip(pid, c["id"], f"{pid}/{c['id']} erro", status="error", step=None, error=str(e)[:1200])
        cur = find(load(), pid) or {}
        pending = [c for c in cur.get("clips") or [] if c.get("status") in ("uploaded", "processing")]
        ready = [c for c in cur.get("clips") or [] if c.get("status") == "ready"]
        if pending:
            # chegou bruto novo enquanto este rodava (ou acabou o tempo): continua na próxima volta/execução
            set_project(pid, f"{pid} continua", status="analyze",
                        step="Continua na próxima execução" if out_of_time() else "Preparando os brutos novos")
        elif ready:
            set_project(pid, f"{pid} pronto", status="ready", step=None,
                        error=(f"Não deu para preparar: {', '.join(errors)}" if errors else None),
                        analyzed_at=now_iso())
        elif not errors:
            set_project(pid, f"{pid} esperando envio", status="draft", step=None)
        else:
            set_project(pid, f"{pid} erro", status="error", step=None,
                        error="Nenhum bruto ficou pronto. " + (f"Falharam: {', '.join(errors)}" if errors else ""))

    # 2) Gerar os vídeos pedidos
    for p in [x for x in load()["items"] if (x.get("render") or {}).get("status") in ("requested", "rendering")
              and not x.get("delete")]:
        if out_of_time():
            break
        try:
            render(p)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            set_render(p["id"], f"{p['id']} render erro", status="error", step=None, error=str(e)[:1500], run_url=RUN_URL)

    for fn in (cleanup_upload_branch, expire_raws):
        try:
            fn()
        except Exception:  # noqa: BLE001
            traceback.print_exc()
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
