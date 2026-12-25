"""Sugere e gera cortes verticais (Shorts) a partir de vídeos longos do YouTube e de VODs da Twitch.

Arquivo de controle: shorts/jobs.json (editado pelo site em docs/shorts.html).

Por vídeo ("job", campo "status"):
  new        -> baixa só o áudio, lê o gráfico de "mais assistidos", transcreve e sugere cortes
  analyzing  -> em andamento
  ready      -> cortes sugeridos em "clips"
  error      -> falhou (veja "error")

Por corte (job.clips[], campo "status"):
  suggested  -> sugerido; você revisa no site (com "saved_at": você salvou para editar e gerar depois)
  approved   -> você aprovou; o worker vai gerar o vídeo 9:16
  rendering  -> gerando
  done       -> pronto; "file_url" aponta para o MP4 na release "shorts" do repositório
  rejected   -> descartado
  error      -> falhou (veja "error")

Sinais usados para pontuar cada segundo do vídeo:
  * heatmap "mais assistidos" do YouTube (quando o vídeo tem visualizações suficientes)
  * volume do áudio e subidas bruscas de volume (batalhas, gritos, narração empolgada)
  * transcrição (faster-whisper, roda na CPU): ritmo da fala, exclamações e expressões de empolgação
  * chat da live (quando o vídeo foi uma live no YouTube com o chat salvo): mensagens por segundo e reações
    como "KKKK", "GG" e 😂, adiantadas alguns segundos porque o chat reage depois do lance
  * clipes da Twitch (VODs, opcional: secrets TWITCH_CLIENT_ID e TWITCH_CLIENT_SECRET): trechos que o público
    clipou, pesados pelas visualizações de cada clipe

VODs longos (mais de FULL_TRANSCRIBE_MAX_MIN minutos): o áudio inteiro é baixado e medido, mas só os trechos
mais promissores (somando até TRANSCRIBE_MAX_MIN minutos) passam pelo Whisper, para caber no tempo do runner.
Um corte aprovado fora desses trechos é transcrito na hora de gerar o vídeo.
"""

from __future__ import annotations

import json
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
JOBS_REL = "shorts/jobs.json"
JOBS_PATH = ROOT / JOBS_REL
TRANSCRIPTS_REL = "shorts/transcripts"
FRAMES_REL = "shorts/frames"

TIME_BUDGET = timedelta(hours=float(os.environ.get("TIME_BUDGET_HOURS", "5")))
START = datetime.now(timezone.utc)
WORK = Path(os.environ.get("WORK_DIR") or tempfile.mkdtemp(prefix="shorts-"))
RUN_URL = os.environ.get("RUN_URL", "")
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"

WHISPER_MODEL = os.environ.get("WHISPER_MODEL") or "small"
RELEASE_TAG = "shorts"

# Bloqueio do YouTube (429/403/"not a bot"): tenta de novo em outra execução (outro IP)
YT_BLOCK_RETRIES = int(os.environ.get("YT_BLOCK_RETRIES", "6"))
YT_BLOCK_WAIT = timedelta(minutes=int(os.environ.get("YT_BLOCK_WAIT_MIN", "40")))
BLOCK_HTTP = ("HTTP Error 429", "HTTP Error 403", "Too Many Requests", "403: Forbidden")

# Saída vertical
OUT_W, OUT_H = 1080, 1920

# Expressões que costumam marcar momentos bons em narração de gameplay (pt/en)
HYPE_WORDS = [
    "nossa", "caramba", "caraca", "meu deus", "olha isso", "olha só", "olha o", "olha a", "que isso",
    "não acredito", "inacreditável", "incrível", "absurdo", "insano", "impressionante", "sensacional",
    "que jogada", "que lance", "jogaço", "lindo", "linda", "perfeito", "perfeita", "vamos", "vamo",
    "acabou", "morreu", "destruiu", "destruído", "massacre", "virou", "virada", "gg", "rapaz", "mano",
    "socorro", "cuidado", "corre", "kkk", "haha", "wow", "omg", "oh my god", "insane", "let's go",
]
HYPE_RE = re.compile(r"(?<!\w)(" + "|".join(re.escape(w) for w in sorted(HYPE_WORDS, key=len, reverse=True)) + r")(?!\w)",
                     re.IGNORECASE)


# Reações típicas no chat de live (pt/en), incluindo os atalhos de emoji do YouTube
REACT_RE = re.compile(
    r"(?<!\w)(k{3,}|(?:ha){2,}h?|(?:rs){2,}|g{2,}|gg\s?wp|pog\w*|lul|lol|lmao|wtf|omg|nossa|caraca|caramba|"
    r"misericórdia|absurdo|insano|monstro|brabo|que isso|clip(?:a|e|ar)?)(?!\w)"
    r"|[😂🤣😱🔥😮🤯👏]|!{2,}|:(?:face[-_]with[-_]tears[-_]of[-_]joy|rolling[-_]on[-_]the[-_]floor[-_]laughing|fire|"
    r"face[-_]screaming[-_]in[-_]fear|clapping[-_]hands|exploding[-_]head):",
    re.IGNORECASE,
)
CHAT_DELAY = int(os.environ.get("CHAT_DELAY_SEC", "6"))  # o chat reage alguns segundos depois do lance
CHAT_MIN_MESSAGES = 50  # com menos que isso o chat não diz muita coisa
CHAT_TIMEOUT = int(os.environ.get("CHAT_TIMEOUT_MIN", "20")) * 60

# VODs longos: acima disso, transcreve só os melhores trechos (até TRANSCRIBE_MAX_MIN minutos no total)
FULL_TRANSCRIBE_MAX = int(os.environ.get("FULL_TRANSCRIBE_MAX_MIN", "90")) * 60
TRANSCRIBE_MAX = int(os.environ.get("TRANSCRIBE_MAX_MIN", "60")) * 60
TRANSCRIBE_PAD = 45  # segundos de folga em volta de cada trecho (o corte pode crescer ao ajustar no site)

TWITCH_VOD_RE = re.compile(r"(?:^|[/.])twitch\.tv/(?:videos|[^/]+/v(?:ideo)?)/v?(\d+)", re.IGNORECASE)


def twitch_vod_id(url: str) -> str | None:
    m = TWITCH_VOD_RE.search(url or "")
    return m.group(1) if m else None



def log(*a):
    print(*a, flush=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def out_of_time() -> bool:
    return datetime.now(timezone.utc) - START > TIME_BUDGET


# ---------------------------------------------------------------- git / arquivo de controle

def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def load_jobs() -> dict:
    if not JOBS_PATH.exists():
        return {"items": []}
    data = json.loads(JOBS_PATH.read_text("utf-8"))
    data.setdefault("items", [])
    return data


def write_jobs(data: dict) -> None:
    JOBS_PATH.parent.mkdir(parents=True, exist_ok=True)
    JOBS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")


def update_job(job_id: str, fn, message: str, files: dict[str, str] | None = None) -> dict | None:
    """Aplica fn(job) na versão mais nova de shorts/jobs.json e faz push.

    `files` são arquivos extras (caminho relativo -> conteúdo) gravados no mesmo commit.
    Sempre parte do estado remoto para não apagar edições feitas pelo site.
    """
    for attempt in range(6):
        if PUSH:
            git("fetch", "--quiet", "origin", BRANCH)
            git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        data = load_jobs()
        job = next((j for j in data["items"] if j.get("id") == job_id), None)
        if job is None:
            log(f"Job {job_id} foi removido; ignorando.")
            return None
        fn(job)
        job["updated_at"] = now_iso()
        write_jobs(data)
        for rel, content in (files or {}).items():
            p = ROOT / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(content, bytes):
                p.write_bytes(content)
            else:
                p.write_text(content, "utf-8")
        if not PUSH:
            return job
        git("add", JOBS_REL, *(files or {}).keys())
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return job
        git("commit", "--quiet", "-m", f"shorts: {message}")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return job
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar shorts/jobs.json no repositório")


def set_job(job_id: str, message: str, files: dict[str, str] | None = None, **fields):
    return update_job(job_id, lambda j: j.update(fields), message, files)


def set_stage(job_id: str, key: str, step: str, message: str | None = None, reset: bool = False, **fields):
    """Muda a etapa da análise e anota quando ela começou (o site mostra as etapas e estima quanto falta)."""
    at = now_iso()

    def fn(j):
        stages = [] if reset else list(j.get("stages") or [])
        if not stages or stages[-1].get("k") != key:
            stages.append({"k": key, "at": at})
        j.update(fields)
        j.update(step=step, stages=stages)
    return update_job(job_id, fn, message or f"{job_id} {key}")


def set_clip(job_id: str, clip_id: str, message: str, **fields):
    def fn(job):
        for c in job.get("clips") or []:
            if c.get("id") == clip_id:
                c.update(fields)
    return update_job(job_id, fn, message)


# ---------------------------------------------------------------- yt-dlp

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ytdl import run_with_fallbacks  # noqa: E402

def ydl_base_opts() -> dict:
    # VODs da Twitch vêm em milhares de pedaços HLS de 10 s: baixar vários ao mesmo tempo encurta muito o download
    opts: dict = {"noplaylist": True, "retries": 10, "fragment_retries": 10, "concurrent_fragment_downloads": 8}
    from ytcookies import to_netscape

    cookies = os.environ.get("YOUTUBE_COOKIES", "").strip()
    if cookies:
        p = WORK / "yt-cookies.txt"
        p.write_text(to_netscape(cookies), "utf-8")
        opts["cookiefile"] = str(p)
    proxy = os.environ.get("YTDLP_PROXY", "").strip()
    if proxy:
        opts["proxy"] = proxy
    return opts


def download_audio(url: str, dest: Path) -> tuple[dict, Path]:
    import yt_dlp

    opts = ydl_base_opts()
    # Twitch tem a faixa "Audio Only"; se faltar, pega a menor qualidade de vídeo (o áudio é o mesmo)
    fmt = "bestaudio/worst" if twitch_vod_id(url) else "bestaudio/best"
    opts.update({"format": fmt, "outtmpl": str(dest / "audio.%(ext)s")})
    def dl(o: dict) -> dict:
        with yt_dlp.YoutubeDL(o) as ydl:
            return ydl.extract_info(url, download=True)

    if twitch_vod_id(url):
        try:
            info = dl(opts)
        except yt_dlp.utils.DownloadError as e:
            msg = str(e)
            if any(k in msg.lower() for k in ("subscriber", "does not exist", "not found", "404", "403", "unavailable")):
                raise RuntimeError("VOD da Twitch indisponível: ele pode ter expirado, sido apagado ou ser só para "
                                   "inscritos.\n\n" + msg) from e
            raise
    else:
        info = run_with_fallbacks(opts, dl, log=print)
    files = [p for p in dest.glob("audio.*") if p.suffix not in (".part", ".ytdl")]
    if not files:
        raise RuntimeError("yt-dlp terminou mas o áudio não foi encontrado")
    return info, files[0]


def download_section(url: str, start: float, end: float, dest: Path) -> Path:
    import yt_dlp
    from yt_dlp.utils import download_range_func

    opts = ydl_base_opts()
    opts.update({
        "format": "bv*[height<=1080]+ba/b[height<=1080]/bv*+ba/b",
        "merge_output_format": "mp4",
        "outtmpl": str(dest / "section.%(ext)s"),
        "download_ranges": download_range_func(None, [(start, end)]),
        "force_keyframes_at_cuts": True,
        # O corte exato recodifica o trecho. Sem isto o ffmpeg usa a qualidade padrão (e VP9 quando a fonte é webm);
        # em H.264 de alta qualidade o "original" fica fiel e abre em qualquer celular ou editor.
        "external_downloader_args": {"ffmpeg_o": ["-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p",
                                                  "-c:a", "aac", "-b:a", "192k", "-f", "mp4"]},
    })
    def dl(o: dict) -> None:
        with yt_dlp.YoutubeDL(o) as ydl:
            if ydl.download([url]):
                raise yt_dlp.utils.DownloadError("yt-dlp não conseguiu baixar o trecho")

    run_with_fallbacks(opts, dl, log=print,
                       before_retry=lambda: [p.unlink(missing_ok=True) for p in dest.glob("section.*")])
    files = [p for p in dest.glob("section.*") if p.suffix not in (".part", ".ytdl")]
    if not files:
        raise RuntimeError("yt-dlp terminou mas o trecho de vídeo não foi encontrado")
    return files[0]


# ---------------------------------------------------------------- chat da live

def react_key(m: str) -> str:
    """Normaliza a reação para contar: "kkkkkk" -> "kkk", ":fire:" -> "🔥"."""
    m = m.lower()
    if re.fullmatch(r"k{3,}", m):
        return "kkk"
    if re.fullmatch(r"(?:ha){2,}h?", m):
        return "haha"
    if re.fullmatch(r"(?:rs){2,}", m):
        return "rsrs"
    if re.fullmatch(r"g{2,}", m):
        return "gg"
    if m.startswith("!"):
        return "!!"
    emoji = {"tears": "😂", "rolling": "🤣", "fire": "🔥", "screaming": "😱", "clapping": "👏", "exploding": "🤯"}
    if m.startswith(":"):
        return next((v for k, v in emoji.items() if k in m), m)
    return m


def parse_chat(path: Path, duration: int) -> dict | None:
    """Lê o arquivo .live_chat.json do yt-dlp (uma ação por linha) e conta por segundo."""
    import numpy as np

    n = max(1, int(duration))
    count = np.zeros(n)
    react = np.zeros(n)
    words: dict[int, list[str]] = {}
    total = 0
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            try:
                obj = json.loads(line)
            except ValueError:
                continue  # última linha cortada quando o download para no tempo limite
            act = obj.get("replayChatItemAction") or {}
            off = act.get("videoOffsetTimeMsec") or obj.get("videoOffsetTimeMsec")
            if off is None:
                continue
            sec = int(int(off) / 1000)
            if not 0 <= sec < n:
                continue
            for a in act.get("actions") or []:
                item = (a.get("addChatItemAction") or {}).get("item") or {}
                weight, rend = 0, None
                if "liveChatTextMessageRenderer" in item:
                    weight, rend = 1, item["liveChatTextMessageRenderer"]
                elif "liveChatPaidMessageRenderer" in item:  # Super Chat vale mais
                    weight, rend = 3, item["liveChatPaidMessageRenderer"]
                elif "liveChatMembershipItemRenderer" in item or "liveChatPaidStickerRenderer" in item:
                    weight = 2
                if not weight:
                    continue
                total += 1
                count[sec] += weight
                if rend:
                    parts = []
                    for run in (rend.get("message") or {}).get("runs") or []:
                        if "text" in run:
                            parts.append(run["text"])
                        elif run.get("emoji"):
                            parts.append(" " + ((run["emoji"].get("shortcuts") or [""])[0]) + " ")
                    hits = [m.group(0) for m in REACT_RE.finditer(" ".join(parts))]
                    if hits:
                        react[sec] += 1
                        words.setdefault(sec, []).extend(react_key(h) for h in hits[:3])
    if total < CHAT_MIN_MESSAGES:
        log(f"[chat] só {total} mensagens; não vou usar o chat")
        return None
    log(f"[chat] {total} mensagens")
    return {"count": count, "react": react, "words": words, "total": total}


def download_chat(url: str, dest: Path, duration: int) -> dict | None:
    """Baixa o replay do chat da live com o yt-dlp (sem o vídeo). Melhor esforço."""
    cmd = [sys.executable, "-m", "yt_dlp", "--skip-download", "--write-subs", "--sub-langs", "live_chat",
           "--no-playlist", "--no-warnings", "-o", str(dest / "chat.%(ext)s")]
    opts = ydl_base_opts()
    if opts.get("cookiefile"):
        cmd += ["--cookies", opts["cookiefile"]]
    if opts.get("proxy"):
        cmd += ["--proxy", opts["proxy"]]
    try:
        subprocess.run(cmd + [url], check=False, timeout=CHAT_TIMEOUT, capture_output=True, text=True)
    except subprocess.TimeoutExpired:
        log(f"[chat] passou de {CHAT_TIMEOUT // 60} min; uso o que já baixou")
    files = sorted(dest.glob("chat*.json*"), key=lambda p: p.stat().st_size, reverse=True)
    if not files:
        log("[chat] o yt-dlp não salvou o chat")
        return None
    return parse_chat(files[0], duration)


def chat_signal(chat: dict, n: int):
    """0..1 por segundo: volume de mensagens e reações, adiantado CHAT_DELAY segundos."""
    import numpy as np

    def shift(x):
        x = np.asarray(x[:n], dtype=float)
        x = np.pad(x, (0, n - len(x)))
        return np.concatenate([x[CHAT_DELAY:], np.zeros(min(CHAT_DELAY, n))])[:n]

    def norm(x):
        top = np.percentile(x[x > 0], 98) if (x > 0).any() else 0
        return np.clip(x / top, 0, 1) if top else np.zeros_like(x)

    rate = smooth(shift(chat["count"]), 7)
    react = smooth(shift(chat["react"]), 7)
    # Volume relativo à média da live (picos se destacam) + quantidade de reações
    return 0.6 * norm(np.clip(rate - smooth(rate, 121) * 0.8, 0, None) + rate * 0.2) + 0.4 * norm(react)


def chat_reason(chat: dict, start: float, end: float) -> str | None:
    """Ex.: "Chat: 84 mensagens em 10 s · “kkk”, “gg”" para o trecho."""
    import numpy as np

    a, b = max(0, int(start)), int(end) + CHAT_DELAY + 1
    c = chat["count"][a:b]
    if not len(c):
        return None
    peak = int(np.convolve(c, np.ones(10), mode="valid").max()) if len(c) >= 10 else int(c.sum())
    tally: dict[str, int] = {}
    for sec in range(a, b):
        for w in chat["words"].get(sec, []):
            tally[w] = tally.get(w, 0) + 1
    top = [w for w, _ in sorted(tally.items(), key=lambda x: -x[1])[:3]]
    return f"Chat: {peak} mensagens em 10 s" + (" · " + ", ".join(f"“{w}”" for w in top) if top else "")


# ---------------------------------------------------------------- sinais

def audio_rms_per_second(path: Path, duration: float | None = None):
    """Volume (dB) de cada segundo do áudio."""
    import numpy as np

    sr = 8000
    # Lê aos poucos (10 min por vez): um VOD de 8 h inteiro na memória passaria de 1 GB
    proc = subprocess.Popen(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", str(path), "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"],
        stdout=subprocess.PIPE,
    )
    sec_bytes = sr * 2
    out, rest = [], b""
    while True:
        buf = proc.stdout.read(sec_bytes * 600)
        if not buf:
            break
        buf = rest + buf
        whole = len(buf) // sec_bytes * sec_bytes
        rest = buf[whole:]
        if whole:
            pcm = np.frombuffer(buf[:whole], dtype=np.int16).astype(np.float32) / 32768.0
            out.append(np.sqrt(np.mean(pcm.reshape(-1, sr) ** 2, axis=1) + 1e-10))
    if proc.wait() != 0:
        raise RuntimeError("ffmpeg não conseguiu ler o áudio")
    if len(rest) >= 2:
        pcm = np.frombuffer(rest[: len(rest) // 2 * 2], dtype=np.int16).astype(np.float32) / 32768.0
        pcm = np.pad(pcm, (0, sr - len(pcm)))
        out.append(np.sqrt(np.mean(pcm.reshape(-1, sr) ** 2, axis=1) + 1e-10))
    rms = np.concatenate(out) if out else np.zeros(0)
    if duration and len(rms) < int(np.ceil(duration)):
        rms = np.pad(rms, (0, int(np.ceil(duration)) - len(rms)))
    return 20 * np.log10(rms + 1e-6)


def load_audio_16k(path: Path, start: float | None = None, length: float | None = None):
    """Áudio mono 16 kHz em float32, o formato que o Whisper espera (opcionalmente só um trecho)."""
    import numpy as np

    seek = (["-ss", f"{start:.2f}"] if start else []) + (["-t", f"{length:.2f}"] if length else [])
    proc = subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", *seek, "-i", str(path), "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
        check=True, capture_output=True,
    )
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


_WHISPER = None


def whisper_model():
    global _WHISPER
    if _WHISPER is None:
        from faster_whisper import WhisperModel

        log(f"[whisper] modelo {WHISPER_MODEL}")
        _WHISPER = WhisperModel(WHISPER_MODEL, device="cpu", compute_type="int8", cpu_threads=os.cpu_count() or 4)
    return _WHISPER


def transcribe(path: Path, ranges: list[tuple[float, float]] | None = None) -> dict:
    """Transcreve o áudio inteiro ou só os trechos `ranges` (início, fim em segundos; os tempos seguem absolutos)."""
    model = whisper_model()
    out = []
    language = None
    last_log = time.time()
    done = 0.0
    total = sum(b - a for a, b in ranges) if ranges else None
    for a, b in ranges or [(0.0, None)]:
        # Decodifica com o ffmpeg em vez de deixar o faster-whisper usar o PyAV: as versões novas do PyAV
        # removeram o argumento `metadata_errors` que o faster-whisper ainda passa (TypeError em open()).
        segments, info = model.transcribe(
            load_audio_16k(path, a, (b - a) if b else None),
            language=os.environ.get("WHISPER_LANGUAGE") or None,
            word_timestamps=True,
            vad_filter=True,
            beam_size=1,
            condition_on_previous_text=False,
        )
        language = language or info.language
        for s in segments:
            words = [[round(a + w.start, 2), round(a + w.end, 2), w.word.strip()] for w in (s.words or []) if w.word.strip()]
            out.append([round(a + s.start, 2), round(a + s.end, 2), s.text.strip(), words])
            if time.time() - last_log > 60:
                prog = f"{(done + s.end) / 60:.1f} de {total / 60:.0f} min" if total else f"{s.end / 60:.1f} min"
                log(f"[whisper] {prog} transcritos")
                last_log = time.time()
        if b:
            done += b - a
    res = {"language": language, "model": WHISPER_MODEL, "segments": out}
    if ranges:
        res["ranges"] = [[round(a, 1), round(b, 1)] for a, b in ranges]
    return res


def pick_transcribe_ranges(score, lengths: list[int], count: int, duration: int) -> list[tuple[float, float]]:
    """VOD longo: escolhe os trechos mais promissores (sem olhar a fala) para transcrever, até TRANSCRIBE_MAX segundos."""
    chosen: list[tuple[int, int]] = []
    budget = TRANSCRIBE_MAX
    for _, a, b in window_candidates(score, lengths):
        if len(chosen) >= count * 4 or budget <= 0:
            break
        if any(min(b, cb) - max(a, ca) > 0 for ca, cb in chosen):
            continue
        a2, b2 = max(0, a - TRANSCRIBE_PAD), min(duration, b + TRANSCRIBE_PAD)
        chosen.append((a2, b2))
        budget -= b2 - a2
    chosen.sort()
    merged: list[list[float]] = []
    for a, b in chosen:
        if merged and a <= merged[-1][1] + 5:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([float(a), float(b)])
    return [(a, b) for a, b in merged]


# ---------------------------------------------------------------- clipes da Twitch (opcional)

def twitch_clips(vod_id: str, duration: int) -> list[dict] | None:
    """Clipes que o público fez deste VOD (API oficial Helix). Precisa de TWITCH_CLIENT_ID e TWITCH_CLIENT_SECRET."""
    import requests

    cid, secret = os.environ.get("TWITCH_CLIENT_ID", "").strip(), os.environ.get("TWITCH_CLIENT_SECRET", "").strip()
    if not cid or not secret:
        log("[twitch] sem TWITCH_CLIENT_ID/TWITCH_CLIENT_SECRET; não vou usar os clipes")
        return None
    r = requests.post("https://id.twitch.tv/oauth2/token", timeout=30,
                      data={"client_id": cid, "client_secret": secret, "grant_type": "client_credentials"})
    r.raise_for_status()
    h = {"Client-Id": cid, "Authorization": f"Bearer {r.json()['access_token']}"}
    r = requests.get("https://api.twitch.tv/helix/videos", params={"id": vod_id}, headers=h, timeout=30)
    r.raise_for_status()
    vids = r.json().get("data") or []
    if not vids:
        return None
    v = vids[0]
    created = datetime.fromisoformat(v["created_at"].replace("Z", "+00:00"))
    iso = lambda d: d.replace(microsecond=0).isoformat().replace("+00:00", "Z")  # noqa: E731
    params = {"broadcaster_id": v["user_id"], "first": 100, "started_at": iso(created),
              "ended_at": iso(min(datetime.now(timezone.utc), created + timedelta(days=60)))}
    out = []
    for _ in range(15):  # até 1500 clipes
        r = requests.get("https://api.twitch.tv/helix/clips", params=params, headers=h, timeout=30)
        r.raise_for_status()
        body = r.json()
        for c in body.get("data") or []:
            off = c.get("vod_offset")
            if c.get("video_id") == vod_id and off is not None and 0 <= off < duration:
                out.append({"start": int(off), "dur": float(c.get("duration") or 30), "views": int(c.get("view_count") or 0)})
        cur = (body.get("pagination") or {}).get("cursor")
        if not cur:
            break
        params["after"] = cur
    log(f"[twitch] {len(out)} clipes deste VOD")
    return out or None


def pct_rank(x):
    """Normaliza para 0..1 pela posição (robusto a outliers)."""
    import numpy as np

    x = np.asarray(x, dtype=float)
    if len(x) < 2 or np.ptp(x) == 0:
        return np.zeros_like(x)
    order = x.argsort(kind="stable")
    ranks = np.empty(len(x))
    ranks[order] = np.arange(len(x))
    return ranks / (len(x) - 1)


def smooth(x, k: int):
    import numpy as np

    if k <= 1:
        return np.asarray(x, dtype=float)
    return np.convolve(x, np.ones(k) / k, mode="same")


def fmt_t(sec: float) -> str:
    sec = int(round(sec))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def build_signals(duration: int, heatmap: list | None, db, transcript: dict, chat: dict | None = None,
                  clips: list | None = None) -> dict:
    import numpy as np

    n = duration
    sig: dict = {}

    # 1) mais assistidos
    if heatmap:
        heat = np.zeros(n)
        for h in heatmap:
            a, b = int(h.get("start_time") or 0), int(np.ceil(h.get("end_time") or 0))
            heat[max(0, a):min(n, b)] = float(h.get("value") or 0)
        sig["heat"] = pct_rank(smooth(heat, 3)) * 0.5 + (heat / (heat.max() or 1)) * 0.5

    # 2) áudio: volume e subidas
    db = np.asarray(db[:n], dtype=float)
    db = np.pad(db, (0, n - len(db)), constant_values=db.min() if len(db) else -60)
    loud = pct_rank(smooth(db, 3))
    short, long_ = smooth(db, 3), smooth(db, 15)
    jump = pct_rank(np.clip(short - long_, 0, None))
    sig["audio"] = 0.6 * loud + 0.4 * jump

    # 3) fala
    wps = np.zeros(n)
    hype = np.zeros(n)
    for s0, s1, text, words in transcript.get("segments", []):
        for w0, w1, _ in words:
            t = int((w0 + w1) / 2)
            if 0 <= t < n:
                wps[t] += 1
        hits = len(HYPE_RE.findall(text)) + text.count("!")
        if hits:
            a, b = max(0, int(s0)), min(n, int(np.ceil(s1)) + 1)
            hype[a:b] += min(hits, 3)
    if wps.any():
        sig["speech"] = 0.6 * pct_rank(smooth(wps, 5)) + 0.4 * np.clip(smooth(hype, 5) / 1.5, 0, 1)

    # 4) chat da live
    if chat:
        sig["chat"] = chat_signal(chat, n)

    # 5) clipes da Twitch: cada clipe soma (1 + log das views) no trecho que ele cobre
    if clips:
        cl = np.zeros(n)
        for c in clips:
            a = max(0, c["start"])
            cl[a:min(n, a + int(np.ceil(c["dur"])))] += 1 + np.log1p(c["views"])
        if cl.any():
            sig["clips"] = np.clip(smooth(cl, 5) / (np.percentile(cl[cl > 0], 90) or 1), 0, 1)
    return sig


def combine(sig: dict):
    import numpy as np

    # Sem chat, os pesos ficam como antes; com chat, ele entra com peso forte (é a reação do público ao vivo)
    weights = {"heat": 0.45, "audio": 0.30, "speech": 0.25, "chat": 0.35, "clips": 0.40}
    present = {k: w for k, w in weights.items() if k in sig}
    total = sum(present.values())
    score = sum(sig[k] * (w / total) for k, w in present.items())
    return np.asarray(smooth(score, 3))


def window_candidates(score, lengths: list[int]):
    import numpy as np
    from numpy.lib.stride_tricks import sliding_window_view

    n = len(score)
    cs = np.concatenate([[0], np.cumsum(score)])
    peak_src = smooth(score, 5)
    out = []
    for L in lengths:
        if L >= n:
            out.append((float(score.mean()), 0, n))
            continue
        means = (cs[L:] - cs[:-L]) / L
        peaks = sliding_window_view(peak_src, L).max(axis=1)
        vals = 0.65 * means + 0.35 * peaks
        for st in range(0, n - L + 1, 2):
            out.append((float(vals[st]), st, st + L))
    out.sort(key=lambda x: -x[0])
    return out


def snap(start: float, end: float, segments: list, duration: float, max_len: float) -> tuple[float, float]:
    """Ajusta início e fim para não cortar no meio de uma frase."""
    starts = [s[0] for s in segments if start - 4 <= s[0] <= start + 1.5]
    if starts:
        start = max(0.0, min(starts, key=lambda x: abs(x - (start - 0.3))) - 0.3)
    ends = [s[1] for s in segments if end - 2 <= s[1] <= end + 4 and s[1] - start <= max_len + 5]
    if ends:
        end = min(duration, max(ends) + 0.4)
    return round(start, 1), round(min(end, duration), 1)


def clip_opts(job: dict) -> tuple[int, int, int]:
    opts = job.get("options") or {}
    count = int(opts.get("count") or 8)
    mn = int(opts.get("min") or 20)
    mx = int(opts.get("max") or 60)
    return count, max(5, min(mn, mx)), max(mn, min(mx, 180))


def suggest_clips(job: dict, info: dict, db, transcript: dict, chat: dict | None = None,
                  tclips: list | None = None) -> tuple[list, list, list | None]:
    import numpy as np

    count, mn, mx = clip_opts(job)
    duration = int(np.ceil(info.get("duration") or len(db)))
    sig = build_signals(duration, info.get("heatmap"), db, transcript, chat, tclips)
    score = combine(sig)
    lengths = sorted({mn, (mn + mx) // 2, mx})
    segments = transcript.get("segments", [])

    chosen: list[tuple[float, int, int]] = []
    for val, a, b in window_candidates(score, lengths):
        if len(chosen) >= count:
            break
        if any(min(b, cb) - max(a, ca) > 0 for _, ca, cb in chosen):
            continue
        chosen.append((val, a, b))

    clips = []
    for i, (val, a, b) in enumerate(chosen, 1):
        start, end = snap(a, b, segments, duration, mx)
        reasons = []
        seg = slice(a, b)
        if "heat" in sig and sig["heat"][seg].mean() >= 0.65:
            reasons.append("Muito revisto no YouTube")
        if sig["audio"][seg].max() >= 0.95 or sig["audio"][seg].mean() >= 0.7:
            reasons.append("Pico de áudio")
        if "speech" in sig and sig["speech"][seg].mean() >= 0.65:
            reasons.append("Narração empolgada")
        if "clips" in sig and sig["clips"][seg].max() >= 0.5:
            n_cl = [c for c in tclips if c["start"] < b and c["start"] + c["dur"] > a]
            if n_cl:
                views = sum(c["views"] for c in n_cl)
                reasons.insert(0, f"{len(n_cl)} clipe{'s' if len(n_cl) > 1 else ''} do público na Twitch"
                                  + (f" ({views:,} views)".replace(",", ".") if views else ""))
        if "chat" in sig and (sig["chat"][seg].max() >= 0.9 or sig["chat"][seg].mean() >= 0.55):
            why = chat_reason(chat, start, end)
            if why:
                reasons.insert(0, why)
        in_win = [s for s in segments if s[1] > start and s[0] < end]
        text = " ".join(s[2] for s in in_win).strip()
        hype = []
        for m in HYPE_RE.findall(text):
            if m.lower() not in hype:
                hype.append(m.lower())
        if hype:
            reasons.append("Falas: " + ", ".join(f"“{h}”" for h in hype[:4]))
        best = max(in_win, key=lambda s: len(HYPE_RE.findall(s[2])) * 2 + s[2].count("!") + min(len(s[2]), 80) / 80,
                   default=None)
        title = (best[2] if best else "").strip(" .,-")[:90]
        clips.append({
            "id": f"c{i}",
            "start": start,
            "end": end,
            "score": int(round(val * 100)),
            "reasons": reasons or ["Momento acima da média do vídeo"],
            "text": text[:600],
            "title": title or f"Corte {fmt_t(start)}",
            "status": "suggested",
            "layout": "crop",
            "crop_x": 0.5,
            "subs": True,
        })

    # Curva de ~300 pontos para o gráfico do site
    pts = 300
    edges = np.linspace(0, len(score), min(pts, len(score)) + 1).astype(int)
    curve = [int(round(score[edges[k]:max(edges[k] + 1, edges[k + 1])].mean() * 100)) for k in range(len(edges) - 1)]
    chat_curve = None
    if "chat" in sig:
        cs = sig["chat"]
        chat_curve = [int(round(cs[edges[k]:max(edges[k] + 1, edges[k + 1])].mean() * 100)) for k in range(len(edges) - 1)]
    return clips, curve, chat_curve


# ---------------------------------------------------------------- etapa 1: analisar

# ---------------------------------------------------------------- câmera (webcam)

def sample_frames(url: str, duration: float, dest: Path, n: int = 8) -> list:
    """Baixa ~1 s de vídeo em n pontos do vídeo e devolve um frame (BGR) de cada."""
    import cv2

    points = [round(duration * (k + 1) / (n + 1), 1) for k in range(n)]
    local = os.environ.get("SHORTS_LOCAL_VIDEO")
    files: list[Path] = []
    if local:
        files = [Path(local)] * n
    else:
        import yt_dlp
        from yt_dlp.utils import download_range_func

        opts = ydl_base_opts()
        opts.update({
            "format": "bv*[height<=720][ext=mp4]/bv*[height<=720]/b[height<=720]/bv*/b",
            "outtmpl": str(dest / "frame-%(section_start)s.%(ext)s"),
            "download_ranges": download_range_func(None, [(p, p + 1.5) for p in points]),
        })

        def dl(o: dict) -> None:
            with yt_dlp.YoutubeDL(o) as ydl:
                if ydl.download([url]):
                    raise yt_dlp.utils.DownloadError("yt-dlp não conseguiu baixar os frames")

        run_with_fallbacks(opts, dl, log=print,
                           before_retry=lambda: [p.unlink(missing_ok=True) for p in dest.glob("frame-*")])
        files = sorted(p for p in dest.glob("frame-*") if p.suffix not in (".part", ".ytdl"))
    frames = []
    for i, f in enumerate(files):
        jpg = dest / f"still-{i}.jpg"
        seek = ["-ss", str(points[i])] if local else []
        r = subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", *seek, "-i", str(f),
                            "-frames:v", "1", "-vf", "scale=1280:-2", str(jpg)], capture_output=True)
        img = cv2.imread(str(jpg)) if r.returncode == 0 and jpg.exists() else None
        if img is not None:
            frames.append(img)
    if not frames:
        raise RuntimeError("Não consegui extrair frames do vídeo para procurar a câmera")
    return frames


def detect_camera(job: dict, duration: float, dest: Path) -> dict:
    """Procura a webcam e devolve os campos do job (cam, frame, cam_status) + o JPG do frame."""
    import cv2
    import camdetect

    frames = sample_frames(job["url"], duration, dest)
    cam = camdetect.detect(frames)
    still = frames[len(frames) // 2]
    h, w = still.shape[:2]
    ok, buf = cv2.imencode(".jpg", cv2.resize(still, (960, int(960 * h / w) // 2 * 2)),
                           [cv2.IMWRITE_JPEG_QUALITY, 82])
    log(f"[camera] {job['id']}: {cam}")
    return {"cam": cam, "cam_auto": cam, "cam_status": "done" if cam else "none", "cam_error": None,
            "frame": f"{FRAMES_REL}/{job['id']}.jpg", "frame_ar": round(w / h, 4), "cam_at": now_iso(),
            "_jpg": buf.tobytes() if ok else None}


def default_layout(job: dict) -> str:
    """Tela cheia por padrão; com webcam detectada, câmera em cima e gameplay embaixo."""
    return "cam" if job.get("cam") else "crop"


def save_camera(job_id: str, found: dict, message: str, extra=None) -> None:
    jpg = found.pop("_jpg", None)

    def fn(j):
        j.update(found)
        # Cortes ainda não mexidos passam para o formato padrão novo
        for c in j.get("clips") or []:
            if c.get("status") == "suggested" and not c.get("layout_set"):
                c["layout"] = default_layout(j)
        if extra:
            extra(j)
    update_job(job_id, fn, message, files={found["frame"]: jpg} if jpg else None)


def find_camera_only(job: dict) -> None:
    """Só procura a câmera (vídeo já analisado antes de existir a detecção)."""
    job_id = job["id"]
    dest = WORK / f"cam-{job_id}"
    dest.mkdir(parents=True, exist_ok=True)
    try:
        set_job(job_id, f"{job_id} camera -> detecting", cam_status="detecting", cam_error=None, run_url=RUN_URL)
        duration = (job.get("yt") or {}).get("duration") or 600
        save_camera(job_id, detect_camera(job, duration, dest), f"{job_id} camera detectada")
    finally:
        shutil.rmtree(dest, ignore_errors=True)


def analyze(job: dict) -> None:
    job_id = job["id"]
    dest = WORK / job_id
    dest.mkdir(parents=True, exist_ok=True)
    try:
        vod = twitch_vod_id(job["url"])
        set_stage(job_id, "audio", f"baixando o áudio {'do VOD da Twitch' if vod else 'do YouTube'}",
                  f"{job_id} -> analyzing", reset=True, status="analyzing", error=None, run_url=RUN_URL)
        local = os.environ.get("SHORTS_LOCAL_MEDIA")  # testes: usa um arquivo local em vez do YouTube
        if local:
            info = json.loads(os.environ.get("SHORTS_LOCAL_INFO") or "{}")
            audio = Path(local)
        else:
            info, audio = download_audio(job["url"], dest)
        duration = info.get("duration") or 0
        db = audio_rms_per_second(audio, duration)
        if not duration:
            duration = len(db)
            info["duration"] = duration
        heat = bool(info.get("heatmap"))
        has_chat = "live_chat" in (info.get("subtitles") or {})
        log(f"[analise] {info.get('title')!r} {fmt_t(duration)} heatmap={'sim' if heat else 'não'} "
            f"chat={'sim' if has_chat else 'não'}")

        partial = duration > FULL_TRANSCRIBE_MAX
        yt = {"id": info.get("id"), "title": info.get("title") or "", "duration": duration, "has_heatmap": heat}
        extra = {}
        if vod:
            yt.update(source="twitch", thumb=info.get("thumbnail") or "", channel=info.get("uploader") or "")
            # Quando o VOD foi criado: o site mostra quantos dias faltam para a Twitch apagar
            if not job.get("vod_created_at") and info.get("timestamp"):
                extra["vod_created_at"] = datetime.fromtimestamp(int(info["timestamp"]), timezone.utc).isoformat()
        set_stage(job_id, "camera", "procurando a sua câmera no vídeo", yt=yt,
                  transcribe_sec=min(duration, TRANSCRIBE_MAX) if partial else None, **extra)
        cam_fields = None
        try:
            cam_fields = detect_camera(job, duration, dest)
        except Exception as e:  # noqa: BLE001
            if not vod and (any(b in str(e) for b in BLOCK_HTTP) or type(e).__name__ == "YouTubeBlocked"):
                raise
            traceback.print_exc()
            cam_fields = {"cam_status": "error", "cam_error": str(e)[:500]}

        tclips = None
        if vod:
            try:
                tclips = twitch_clips(vod, int(duration))
            except Exception:  # noqa: BLE001
                traceback.print_exc()  # sem os clipes, os outros sinais continuam valendo

        ranges = None
        if partial:
            # VOD longo: escolhe os trechos promissores só pelo áudio (e clipes) e transcreve só eles
            import numpy as np

            count, mn, mx = clip_opts(job)
            pre = combine(build_signals(int(np.ceil(duration)), info.get("heatmap"), db, {"segments": []}, None, tclips))
            ranges = pick_transcribe_ranges(pre, sorted({mn, mx}), count, int(np.ceil(duration)))
            tsec = sum(b - a for a, b in ranges)
            log(f"[whisper] VOD longo ({fmt_t(duration)}): transcrevendo {len(ranges)} trechos, {fmt_t(tsec)} no total")
            set_stage(job_id, "transcribe", f"transcrevendo os {len(ranges)} trechos mais animados ({fmt_t(tsec)} de "
                      f"{fmt_t(duration)} de áudio)", f"{job_id} transcrevendo", transcribe_sec=tsec)
        else:
            set_stage(job_id, "transcribe", f"transcrevendo {fmt_t(duration)} de áudio (pode levar alguns minutos)",
                      f"{job_id} transcrevendo")
        t0 = time.time()
        transcript = transcribe(audio, ranges)
        log(f"[whisper] {len(transcript['segments'])} trechos em {time.time() - t0:.0f}s, idioma {transcript['language']}")

        chat = None
        local_chat = os.environ.get("SHORTS_LOCAL_CHAT")  # testes: arquivo .live_chat.json local
        try:
            if local_chat:
                chat = parse_chat(Path(local_chat), int(duration))
            elif has_chat:
                set_stage(job_id, "chat", "baixando o chat da live (pode levar alguns minutos)")
                chat = download_chat(job["url"], dest, int(duration))
        except Exception:  # noqa: BLE001
            traceback.print_exc()  # sem o chat, os outros sinais continuam valendo
            chat = None

        suggest_at = now_iso()
        clips, curve, chat_curve = suggest_clips(job, info, db, transcript, chat, tclips)
        layout = "cam" if (cam_fields or {}).get("cam") else "crop"
        for c in clips:
            c["layout"] = layout
        rel = f"{TRANSCRIPTS_REL}/{job_id}.json"
        files = {rel: json.dumps(transcript, ensure_ascii=False, separators=(",", ":")) + "\n"}
        jpg = (cam_fields or {}).pop("_jpg", None)
        if jpg:
            files[cam_fields["frame"]] = jpg

        def finish(j):
            keep = [c for c in j.get("clips") or [] if c.get("status") in ("approved", "rendering", "done")
                    or (c.get("status") == "suggested" and c.get("saved_at"))]  # salvos por você
            used = {c["id"] for c in keep}
            for c in clips:
                k = 1
                while c["id"] in used:
                    c["id"] = f"c{len(used) + k}"
                    k += 1
                used.add(c["id"])
            if cam_fields and not (j.get("cam_source") == "manual" and j.get("cam")):
                j.update(cam_fields)
            stages = list(j.get("stages") or [])
            if stages:
                stages.append({"k": "suggest", "at": suggest_at})
                stages.append({"k": "done", "at": now_iso()})
            j.update(status="ready", step=None, error=None, clips=keep + clips, curve=curve, stages=stages,
                     yt_blocks=0, next_try_at=None,
                     transcript=rel, language=transcript["language"], analyzed_at=now_iso(),
                     chat_curve=chat_curve, chat_total=(chat or {}).get("total"),
                     signals=[s for s, ok in (("heatmap", heat), ("audio", True),
                                              ("transcricao_parcial" if ranges else "transcricao",
                                               bool(transcript["segments"])),
                                              ("chat", bool(chat)), ("clips", bool(tclips))) if ok])
        update_job(job_id, finish, f"{job_id} -> ready ({len(clips)} cortes)", files=files)
        log(f"[ok] {job_id}: {len(clips)} cortes sugeridos")
    finally:
        shutil.rmtree(dest, ignore_errors=True)


# ---------------------------------------------------------------- etapa 2: gerar o corte

def ass_time(t: float) -> str:
    t = max(0.0, t)
    h = int(t // 3600)
    m = int(t % 3600 // 60)
    s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"


# Formatos de saída (proporção -> largura x altura)
FORMATS = {"9:16": (1080, 1920), "4:5": (1080, 1350), "1:1": (1080, 1080), "16:9": (1920, 1080)}
FORMAT_ORDER = ["9:16", "4:5", "1:1", "16:9"]

# Estilos da legenda queimada
SUB_STYLES = ("classic", "highlight", "box")
SUB_DEFAULT_COLOR = "#ffd43b"


def clip_formats(clip: dict) -> list[str]:
    fmts = [f for f in FORMAT_ORDER if f in (clip.get("formats") or [])]
    return fmts or ["9:16"]


def ass_color(hex_color: str, alpha: int = 0) -> str:
    """#rrggbb -> &HAABBGGRR (formato de cor do ASS)."""
    h = (hex_color or SUB_DEFAULT_COLOR).lstrip("#")
    if not re.fullmatch(r"[0-9a-fA-F]{6}", h):
        h = SUB_DEFAULT_COLOR.lstrip("#")
    return f"&H{alpha:02X}{h[4:6]}{h[2:4]}{h[0:2]}".upper()


def ass_text(t: str) -> str:
    return t.replace("\\", "").replace("{", "(").replace("}", ")")


def build_ass(words: list, start: float, end: float, margin_v: int = 520, style: str = "classic",
              color: str = SUB_DEFAULT_COLOR, size: tuple[int, int] = (OUT_W, OUT_H)) -> str:
    """Legenda estilo Shorts: poucas palavras por vez, grandes.

    classic   -> branca com contorno preto
    highlight -> a palavra que está sendo falada muda de cor (estilo dos clipes virais)
    box       -> texto preto numa caixa colorida
    """
    W, H = size
    k = min(W, H) / 1080
    ws = [(w0 - start, w1 - start, txt) for w0, w1, txt in words if w0 >= start - 0.05 and w0 < end]
    chunks: list[list] = []
    for w in ws:
        cur = chunks[-1] if chunks else None
        if (cur is None or len(cur) >= 4 or w[0] - cur[0][0] > 1.6 or w[0] - cur[-1][1] > 0.6
                or cur[-1][2].endswith((".", "!", "?", ","))):
            chunks.append([w])
        else:
            cur.append(w)
    hl = ass_color(color)
    lines = []
    for i, ch in enumerate(chunks):
        a = ch[0][0]
        b = max(ch[-1][1], a + 0.5)
        if i + 1 < len(chunks):
            b = min(b, chunks[i + 1][0][0])
        b = min(b, end - start)
        if b <= a:
            continue
        words_up = [ass_text(w[2]).upper().strip() for w in ch]
        if style == "highlight" and len(ch) > 1:
            # Um evento por palavra: a falada aparece na cor de destaque, as outras em branco
            for j in range(len(ch)):
                wa = a if j == 0 else max(a, ch[j][0])
                wb = b if j + 1 == len(ch) else min(b, max(wa + 0.05, ch[j + 1][0]))
                if wb <= wa:
                    continue
                text = " ".join(f"{{\\c{hl}}}{t}{{\\c&H00FFFFFF&}}" if n == j else t for n, t in enumerate(words_up))
                lines.append(f"Dialogue: 0,{ass_time(wa)},{ass_time(wb)},Main,,0,0,0,,{text}")
            continue
        if style == "highlight":
            text = f"{{\\c{hl}}}{words_up[0]}"
        else:
            text = " ".join(words_up)
        lines.append(f"Dialogue: 0,{ass_time(a)},{ass_time(b)},Main,,0,0,0,,{text}")
    if style == "box":
        # BorderStyle 3 = caixa opaca atrás do texto (a cor da caixa vem do contorno)
        st = (f"Style: Main,DejaVu Sans,{round(70 * k)},&H00101010,&H00101010,{hl},{hl},-1,0,0,0,100,100,0,0,3,"
              f"{round(14 * k)},0,2,{round(80 * k)},{round(80 * k)},{margin_v},1")
    elif style == "highlight":
        st = (f"Style: Main,DejaVu Sans,{round(84 * k)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,"
              f"{round(7 * k)},{round(3 * k)},2,{round(60 * k)},{round(60 * k)},{margin_v},1")
    else:
        st = (f"Style: Main,DejaVu Sans,{round(76 * k)},&H00FFFFFF,&H00FFFFFF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,"
              f"{round(6 * k)},{round(2 * k)},2,{round(70 * k)},{round(70 * k)},{margin_v},1")
    header = f"""[Script Info]
ScriptType: v4.00+
PlayResX: {W}
PlayResY: {H}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
{st}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    return header + "\n".join(lines) + "\n"


# Posição da legenda escolhida no site (distância até a base, em fração da altura). "auto" = como antes.
SUB_POS = {"high": 0.62, "middle": 0.42, "low": 0.25}


def subs_margin(clip: dict, size: tuple[int, int] = (OUT_W, OUT_H)) -> int:
    """Distância da legenda até a base da tela."""
    W, H = size
    pos = clip.get("sub_pos") or "auto"
    if pos in SUB_POS:
        return int(H * SUB_POS[pos])
    if W > H:  # horizontal: perto da base, como legenda de filme
        return int(H * 0.08)
    layout = clip.get("layout")
    if layout == "crop":
        return int(H * 0.27)
    if layout == "cam" and clip.get("_cam"):
        # Logo abaixo da câmera, sobre o começo do gameplay (como nos clipes da Twitch)
        return int(H - (cam_top_height(clip["_cam"], size) + 230 * H / OUT_H))
    zoom = min(2.5, max(1.0, float(clip.get("zoom", 1.0))))
    video_bottom = (H + W * 9 / 16 * zoom) / 2
    return int(max(H * 0.17, H - (video_bottom + 120 * H / OUT_H)))


def cam_top_height(cam: dict, size: tuple[int, int] = (OUT_W, OUT_H)) -> int:
    """Altura da faixa da câmera no topo: segue o formato da webcam, entre 28% e 45% da tela."""
    W, H = size
    ar = float(cam.get("ar") or 1.5)
    return int(min(H * 0.45, max(H * 0.28, W / ar)) // 2 * 2)


# ---------------------------------------------------------------- enquadramento (fixo, por pontos ou seguindo a ação)

def window_frac(clip: dict, size: tuple[int, int], src_ar: float) -> float:
    """Que fração da largura do vídeo original cabe no recorte (1 = cabe inteiro, sem mover)."""
    W, H = size
    layout = clip.get("layout")
    if W > H:
        return 1.0
    if layout == "cam" and clip.get("_cam"):
        box_h = H - cam_top_height(clip["_cam"], size)
        return min(1.0, (W / box_h) / src_ar)
    if layout in ("crop", "cam"):
        return min(1.0, (W / H) / src_ar)
    zoom = min(2.5, max(1.0, float(clip.get("zoom", 1.0))))
    return min(1.0, 1 / zoom)


def offset_to_center(x: float, win: float) -> float:
    return win / 2 + min(1.0, max(0.0, x)) * (1 - win)


def center_to_offset(c: float, win: float) -> float:
    if win >= 0.999:
        return 0.5
    return min(1.0, max(0.0, (c - win / 2) / (1 - win)))


def piecewise_expr(points: list[tuple[float, float]]) -> str:
    """Expressão do ffmpeg (variável t) que passa pelos pontos (t, valor), em linha reta entre eles."""
    pts = sorted((round(t, 2), round(v, 4)) for t, v in points)
    dedup: list[tuple[float, float]] = []
    for t, v in pts:
        if dedup and t - dedup[-1][0] < 0.05:
            dedup[-1] = (t, v)
        else:
            dedup.append((t, v))
    if len(dedup) == 1:
        return f"{dedup[0][1]}"
    expr = f"{dedup[-1][1]}"
    for (t0, v0), (t1, v1) in reversed(list(zip(dedup, dedup[1:]))):
        seg = f"{v0}+({v1 - v0:.4f})*(t-{t0})/{max(0.01, t1 - t0):.2f}" if abs(v1 - v0) > 1e-4 else f"{v0}"
        expr = f"if(lt(t,{t1}),{seg},{expr})"
    return f"if(lt(t,{dedup[0][0]}),{dedup[0][1]},{expr})"


def probe_size(src: Path) -> tuple[int, int]:
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                        "-of", "csv=p=0", str(src)], capture_output=True, text=True)
    try:
        w, h = (int(x) for x in r.stdout.strip().split(",")[:2])
        return w, h
    except Exception:  # noqa: BLE001
        return 1920, 1080


def motion_profile(src: Path, cam: dict | None, fps: int = 5, w: int = 192):
    """Movimento por coluna ao longo do tempo: matriz (amostras x colunas), a partir de quadros pequenos em cinza."""
    import numpy as np

    sw, sh = probe_size(src)
    h = max(2, int(round(w * sh / sw / 2)) * 2)
    r = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", str(src), "-vf",
                        f"fps={fps},scale={w}:{h},format=gray", "-f", "rawvideo", "-"], capture_output=True)
    raw = np.frombuffer(r.stdout, dtype=np.uint8)
    n = raw.size // (w * h)
    if n < 3:
        return None, fps
    fr = raw[: n * w * h].reshape(n, h, w).astype(np.float32)
    diff = np.abs(np.diff(fr, axis=0))
    if cam:  # o rosto na webcam se mexe o tempo todo: não conta como ação
        x0, y0 = int(cam["x"] * w), int(cam["y"] * h)
        x1, y1 = int((cam["x"] + cam["w"]) * w) + 1, int((cam["y"] + cam["h"]) * h) + 1
        diff[:, y0:y1, x0:x1] = 0
    diff[diff < 12] = 0  # ruído de compressão
    return diff.sum(axis=1), fps


def track_path(src: Path, clip: dict, win: float, duration: float) -> list[tuple[float, float]] | None:
    """Caminho do centro do recorte (fração da largura) que acompanha onde há mais movimento.

    Só muda de posição quando a ação fica um tempo longe do centro atual, e desliza em ~0,7 s,
    para o vídeo não ficar tremendo.
    """
    import numpy as np

    if win >= 0.98:
        return None
    prof, fps = motion_profile(src, clip.get("_cam"))
    if prof is None:
        return None
    n, cols = prof.shape
    k = max(1, int(round(win * cols)))
    # Soma do movimento dentro de cada janela possível, por amostra (suavizada no tempo)
    csum = np.cumsum(np.pad(prof, ((0, 0), (1, 0))), axis=1)
    win_sum = csum[:, k:] - csum[:, :-k]
    kern = np.ones(int(fps * 1.5)) / int(fps * 1.5)
    smooth = np.apply_along_axis(lambda v: np.convolve(v, kern, mode="same"), 0, win_sum)
    best = (smooth.argmax(axis=1) + k / 2) / cols  # centro da melhor janela
    strength = smooth.max(axis=1)
    if float(np.median(strength)) < 1e-3 * k * prof.shape[0] or not np.isfinite(best).all():
        return None
    start_c = offset_to_center(float(clip.get("crop_x", 0.5)), win)
    cur = float(np.median(best[: max(1, int(fps * 2))])) if n else start_c
    points = [(0.0, cur)]
    away = 0
    thresh = max(0.06, win * 0.35)
    hold = int(fps * 1.0)
    for i in range(n):
        target = float(best[i])
        if abs(target - cur) > thresh:
            away += 1
            if away >= hold:
                t = (i - hold) / fps
                tgt = float(np.median(best[max(0, i - max(1, fps // 2)):i + 1]))
                if t > points[-1][0] + 0.2:
                    points.append((t, cur))
                points.append((min(duration, t + 0.7), tgt))
                cur, away = tgt, 0
        else:
            away = 0
    lo, hi = win / 2, 1 - win / 2
    return [(t, min(hi, max(lo, c))) for t, c in points]


def framing_path(clip: dict, src: Path | None, duration: float, ref_win: float) -> list[tuple[float, float]] | None:
    """Caminho do centro do recorte pelo modo escolhido no site. None = posição fixa (crop_x)."""
    mode = clip.get("frame_mode") or "fixed"
    if mode == "keys":
        keys = [(float(t), float(x)) for t, x in (clip.get("crop_keys") or []) if 0 <= float(t) <= duration + 1]
        if keys:
            return [(t, offset_to_center(x, ref_win)) for t, x in sorted(keys)]
    if mode == "track" and src is not None:
        try:
            return track_path(src, clip, ref_win, duration)
        except Exception:  # noqa: BLE001
            traceback.print_exc()  # sem o acompanhamento, usa a posição fixa
    return None


def x_for(clip: dict, path: list[tuple[float, float]] | None, win: float) -> str:
    """Posição horizontal do recorte (0 = esquerda, 1 = direita), fixa ou como expressão no tempo."""
    if not path:
        return f"{min(1.0, max(0.0, float(clip.get('crop_x', 0.5)))):.4f}"
    pts = [(t, center_to_offset(c, win)) for t, c in path]
    return piecewise_expr(pts)


def video_filter(clip: dict, subs: bool, size: tuple[int, int] = (OUT_W, OUT_H), cx: str | None = None) -> str:
    W, H = size
    cx = cx if cx is not None else f"{min(1.0, max(0.0, float(clip.get('crop_x', 0.5)))):.4f}"
    cam = clip.get("_cam")
    if W > H:
        # Horizontal: o vídeo inteiro, sem cortar nada
        f = (f"[0:v]scale={W}:{H}:force_original_aspect_ratio=decrease,"
             f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2,setsar=1[v]")
    elif clip.get("layout") == "cam" and cam:
        # Câmera em cima (só o conteúdo da webcam, sem moldura) e gameplay em tela cheia embaixo
        top = cam_top_height(cam, size)
        bot = H - top
        x, y, w, h = (min(1.0, max(0.0, float(cam[k]))) for k in ("x", "y", "w", "h"))
        f = (f"[0:v]split=2[a][b];"
             f"[a]crop=iw*{w:.4f}:ih*{h:.4f}:iw*{x:.4f}:ih*{y:.4f},"
             f"scale={W}:{top}:force_original_aspect_ratio=increase,crop={W}:{top}[top];"
             f"[b]scale={W}:{bot}:force_original_aspect_ratio=increase,"
             f"crop={W}:{bot}:'(iw-{W})*({cx})':(ih-{bot})/2[bot];"
             f"[top][bot]vstack=inputs=2,setsar=1[v]")
    elif clip.get("layout") in ("crop", "cam"):
        # Preenche a tela toda cortando as laterais
        f = (f"[0:v]scale={W}:{H}:force_original_aspect_ratio=increase,"
             f"crop={W}:{H}:'(iw-{W})*({cx})':(ih-{H})/2,setsar=1[v]")
    else:
        # Vídeo inteiro no centro, com o próprio vídeo desfocado no fundo
        zoom = min(2.5, max(1.0, float(clip.get("zoom", 1.0))))
        fw = int(round(W * zoom / 2) * 2)
        f = (f"[0:v]split=2[a][b];"
             f"[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},"
             f"boxblur=24:2,eq=brightness=-0.12[bg];"
             f"[b]scale={fw}:-2,crop={W}:ih:'(iw-{W})*({cx})':0[fg];"
             f"[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]")
    if subs:
        f = f[:-3] + "[v0];[v0]subtitles=subs.ass[v]"
    return f


def render_file(src: Path, clip: dict, words: list | None, dest: Path, fmt: str = "9:16",
                path: list[tuple[float, float]] | None = None) -> Path:
    size = FORMATS.get(fmt, FORMATS["9:16"])
    subs = bool(clip.get("subs")) and bool(words)
    if subs:
        style = clip.get("sub_style") if clip.get("sub_style") in SUB_STYLES else "classic"
        (dest / "subs.ass").write_text(build_ass(words, float(clip["start"]), float(clip["end"]), subs_margin(clip, size),
                                                 style, clip.get("sub_color") or SUB_DEFAULT_COLOR, size), "utf-8")
    sw, sh = probe_size(src)
    win = window_frac(clip, size, sw / sh)
    cx = x_for(clip, path, win)
    out = dest / f"short-{fmt.replace(':', 'x')}.mp4"
    cmd = [
        "ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(src),
        "-filter_complex", video_filter(clip, subs, size, cx), "-map", "[v]", "-map", "0:a?",
        "-t", f"{float(clip['end']) - float(clip['start']):.2f}",
        "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", str(out),
    ]
    subprocess.run(cmd, check=True, cwd=dest)
    return out


def original_file(src: Path, dest: Path) -> Path:
    """O trecho como veio do vídeo (horizontal, sem recorte nem legenda), só reempacotado em MP4."""
    out = dest / "original.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a:0?",
                    "-c", "copy", "-movflags", "+faststart", str(out)], check=True)
    return out


def github_api(method: str, url: str, **kw):
    import requests

    token = os.environ.get("GITHUB_TOKEN", "")
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28", **kw.pop("headers", {})}
    r = requests.request(method, url, headers=headers, timeout=600, **kw)
    return r


def upload_release_asset(path: Path, name: str, old_url: str | None) -> str:
    repo = os.environ.get("GITHUB_REPOSITORY")
    if not repo or not os.environ.get("GITHUB_TOKEN"):
        raise RuntimeError("GITHUB_REPOSITORY/GITHUB_TOKEN ausentes: não dá para publicar o corte")
    api = f"https://api.github.com/repos/{repo}"
    r = github_api("GET", f"{api}/releases/tags/{RELEASE_TAG}")
    if r.status_code == 404:
        r = github_api("POST", f"{api}/releases", json={
            "tag_name": RELEASE_TAG, "target_commitish": BRANCH, "name": "Cortes para Shorts",
            "body": "Arquivos gerados automaticamente pelo site (docs/shorts.html). Pode apagar os antigos.",
            "prerelease": True, "make_latest": "false",
        })
    r.raise_for_status()
    release = r.json()
    for a in release.get("assets", []):
        if a["name"] == name or (old_url and a.get("browser_download_url") == old_url):
            github_api("DELETE", f"{api}/releases/assets/{a['id']}")
    upload_url = release["upload_url"].split("{")[0]
    with open(path, "rb") as fh:
        r = github_api("POST", upload_url, params={"name": name}, data=fh,
                       headers={"Content-Type": "video/mp4"})
    r.raise_for_status()
    return r.json()["browser_download_url"]


def delete_release_asset(url: str) -> None:
    repo = os.environ.get("GITHUB_REPOSITORY")
    if not repo:
        return
    api = f"https://api.github.com/repos/{repo}"
    r = github_api("GET", f"{api}/releases/tags/{RELEASE_TAG}")
    if not r.ok:
        return
    for a in r.json().get("assets", []):
        if a.get("browser_download_url") == url:
            github_api("DELETE", f"{api}/releases/assets/{a['id']}")


def load_transcript(job: dict) -> dict:
    rel = job.get("transcript")
    if not rel or not (ROOT / rel).exists():
        return {}
    return json.loads((ROOT / rel).read_text("utf-8"))


def load_words(job: dict) -> list:
    return [w for s in load_transcript(job).get("segments", []) for w in s[3]]


def clip_words(job: dict, start: float, end: float, src: Path) -> list:
    """Palavras do corte. VOD longo com o corte fora dos trechos transcritos: transcreve o trecho baixado agora."""
    data = load_transcript(job)
    words = [w for s in data.get("segments", []) for w in s[3]]
    ranges = data.get("ranges")
    if not ranges or any(a <= start and end <= b for a, b in ranges):
        return words
    log("[whisper] corte fora dos trechos já transcritos: transcrevendo o trecho")
    part = transcribe(src)
    return [w for w in words if not start - 0.05 <= w[0] < end] + \
        [[round(start + w0, 2), round(start + w1, 2), t] for s in part["segments"] for w0, w1, t in s[3]]


def fetch_section(job: dict, start: float, end: float, dest: Path) -> Path:
    local = os.environ.get("SHORTS_LOCAL_VIDEO")
    if not local:
        return download_section(job["url"], start, end, dest)
    src = dest / "section.mp4"
    subprocess.run(["ffmpeg", "-nostdin", "-y", "-loglevel", "error", "-ss", str(start), "-to", str(end),
                    "-i", local, "-c:v", "libx264", "-c:a", "aac", str(src)], check=True)
    return src


def publish_file(out: Path, name: str, old_url: str | None) -> str:
    if PUSH:
        return upload_release_asset(out, name, old_url)
    keep = WORK / name
    shutil.copy(out, keep)
    return str(keep)


def save_original(job: dict, clip: dict, src: Path, start: float, end: float, dest: Path) -> dict:
    """Publica o corte original e devolve o campo "original" do corte."""
    out = original_file(src, dest)
    w, h = probe_size(out)
    size = out.stat().st_size
    log(f"[original] {w}x{h} {size / 1e6:.1f} MB")
    url = publish_file(out, f"{job['id']}-{clip['id']}-original-{int(time.time())}.mp4", (clip.get("original") or {}).get("url"))
    out.unlink(missing_ok=True)
    return {"status": "done", "url": url, "size": size, "width": w, "height": h, "start": start, "end": end}


def render_original(job: dict, clip: dict) -> None:
    """Só o original, para cortes que ficaram prontos antes de ele existir (botão "Preparar original")."""
    job_id, clip_id = job["id"], clip["id"]
    # O mesmo trecho do vídeo pronto, mesmo que início e fim tenham sido editados depois
    ref = clip.get("rendered") or clip
    start, end = float(ref["start"]), float(ref["end"])
    dest = WORK / f"{job_id}-{clip_id}-original"
    dest.mkdir(parents=True, exist_ok=True)
    try:
        src = fetch_section(job, start, end, dest)
        original = save_original(job, clip, src, start, end, dest)
        set_clip(job_id, clip_id, f"{job_id}/{clip_id} original -> done", original=original)
    finally:
        shutil.rmtree(dest, ignore_errors=True)


def render(job: dict, clip: dict) -> None:
    job_id, clip_id = job["id"], clip["id"]
    dest = WORK / f"{job_id}-{clip_id}"
    dest.mkdir(parents=True, exist_ok=True)
    try:
        set_clip(job_id, clip_id, f"{job_id}/{clip_id} -> rendering", status="rendering", error=None,
                 step="baixando o trecho", run_url=RUN_URL)
        start, end = float(clip["start"]), float(clip["end"])
        if end - start < 1:
            raise RuntimeError("O corte precisa ter pelo menos 1 segundo")
        src = fetch_section(job, start, end, dest)
        # O original sai junto com o editado; se falhar, o editado continua e o site oferece tentar de novo
        try:
            original = save_original(job, clip, src, start, end, dest)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            original = {**(clip.get("original") or {}), "status": "error", "error": str(e)[:500], "run_url": RUN_URL}
        fmts = clip_formats(clip)
        cam = clip.get("cam") or job.get("cam")
        if clip.get("layout") == "cam" and not cam:
            log("Formato câmera em cima sem área da câmera definida: usando tela cheia")
        words = clip_words(job, start, end, src) if clip.get("subs") else load_words(job)
        full = {**clip, "_cam": cam}
        # Caminho do enquadramento (segue a ação ou pontos marcados), calculado uma vez para todos os formatos
        sw, sh = probe_size(src)
        ref_win = window_frac(full, FORMATS["9:16"], sw / sh)
        if (clip.get("frame_mode") or "fixed") != "fixed":
            set_clip(job_id, clip_id, f"{job_id}/{clip_id} enquadrando",
                     step="procurando onde está a ação" if clip.get("frame_mode") == "track" else "aplicando os pontos do enquadramento")
        path = framing_path(full, src, end - start, ref_win)
        files: dict = {}
        old_files = clip.get("files") or {}
        for n, fmt in enumerate(fmts, 1):
            set_clip(job_id, clip_id, f"{job_id}/{clip_id} gerando {fmt}",
                     step=f"gerando o vídeo {fmt}" + (f" ({n} de {len(fmts)})" if len(fmts) > 1 else ""))
            out = render_file(src, full, words, dest, fmt, path)
            size = out.stat().st_size
            log(f"[render] {fmt} {out} {size / 1e6:.1f} MB")
            name = f"{job_id}-{clip_id}-{fmt.replace(':', 'x')}-{int(time.time())}.mp4"
            old_url = (old_files.get(fmt) or {}).get("url") or (clip.get("file_url") if fmt == "9:16" else None)
            url = publish_file(out, name, old_url)
            files[fmt] = {"url": url, "size": size}
            out.unlink(missing_ok=True)
        # Formatos que você desmarcou: o arquivo antigo sai da release
        for fmt, f in old_files.items():
            if fmt not in files and (f or {}).get("url") and PUSH:
                try:
                    delete_release_asset(f["url"])
                except Exception:  # noqa: BLE001
                    traceback.print_exc()
        main_fmt = "9:16" if "9:16" in files else fmts[0]
        url, size = files[main_fmt]["url"], files[main_fmt]["size"]
        track = None
        if path and len(path) > 1:
            track = {"mode": clip.get("frame_mode"), "moves": sum(1 for a, b in zip(path, path[1:]) if abs(a[1] - b[1]) > 0.01),
                     "path": [[round(t, 2), round(center_to_offset(c, ref_win), 3)] for t, c in path]}
        set_clip(job_id, clip_id, f"{job_id}/{clip_id} -> done", status="done", step=None, error=None,
                 file_url=url, file_size=size, files=files, file_format=main_fmt, original=original, track=track,
                 rendered_at=now_iso(), yt_blocks=0, next_try_at=None,
                 rendered={**{k: clip.get(k) for k in RENDER_KEYS},
                           "cam": cam if clip.get("layout") == "cam" else None})
        log(f"[ok] {job_id}/{clip_id}: {url}")
    finally:
        shutil.rmtree(dest, ignore_errors=True)


# Campos do corte que mudam o vídeo gerado (o site compara com "rendered" para oferecer "Gerar de novo")
RENDER_KEYS = ("start", "end", "layout", "crop_x", "zoom", "subs", "sub_style", "sub_color", "sub_pos",
               "frame_mode", "crop_keys", "formats")


# ---------------------------------------------------------------- Reels

def reel_caption(job: dict, clip: dict) -> str:
    title = (clip.get("title") or "").strip()
    if re.fullmatch(r"Corte [\d:]+", title):
        title = ""
    parts = [title or (job.get("yt") or {}).get("title") or ""]
    parts.append(f"Vídeo completo: {job['url']}")
    return "\n\n".join(p for p in parts if p)


def publish_reel(job: dict, clip: dict) -> None:
    import platforms
    import requests

    job_id, clip_id = job["id"], clip["id"]
    if not platforms.configured("facebook"):
        raise RuntimeError(platforms.missing_help("facebook"))
    if clip.get("status") != "done" or not clip.get("file_url"):
        raise RuntimeError("O corte precisa estar gerado (Pronto) antes de virar Reel")
    vertical = ((clip.get("files") or {}).get("9:16") or {}).get("url") or (clip.get("file_url") if not clip.get("files") else None)
    if not vertical:
        raise RuntimeError("O Reel precisa da versão vertical 9:16: marque o formato 9:16 e gere o corte de novo")
    if not 3 <= float(clip["end"]) - float(clip["start"]) <= 90:
        raise RuntimeError("O Facebook só aceita Reels de 3 a 90 segundos")
    set_clip(job_id, clip_id, f"{job_id}/{clip_id} reel -> uploading",
             fb_reel={"status": "uploading", "run_url": RUN_URL})
    dest = WORK / f"reel-{job_id}-{clip_id}.mp4"
    try:
        with requests.get(vertical, stream=True, timeout=(30, 600)) as r:
            r.raise_for_status()
            with open(dest, "wb") as fh:
                for chunk in r.iter_content(1024 * 1024):
                    fh.write(chunk)
        res = platforms.facebook_publish_reel(dest, reel_caption(job, clip))
        set_clip(job_id, clip_id, f"{job_id}/{clip_id} reel -> done",
                 fb_reel={"status": "done", "id": res["id"], "url": res["url"], "uploaded_at": now_iso()})
        log(f"[reel] {job_id}/{clip_id}: {res['url']}")
    finally:
        dest.unlink(missing_ok=True)


# ---------------------------------------------------------------- main

def main() -> int:
    WORK.mkdir(parents=True, exist_ok=True)
    if PUSH:
        git("config", "user.name", "github-actions[bot]")
        git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")

    failures = 0

    from ytdl import YouTubeBlocked

    yt_blocked = False  # depois de um bloqueio, não insiste com o YouTube nesta execução

    def is_block(e: Exception, job: dict | None = None) -> bool:
        if job and twitch_vod_id(job.get("url", "")):
            return False  # a Twitch não bloqueia o GitHub como o YouTube; 403 lá é VOD só para inscritos
        return isinstance(e, YouTubeBlocked) or any(b in str(e) for b in BLOCK_HTTP)

    def due(obj: dict) -> bool:
        t = obj.get("next_try_at")
        return not t or datetime.fromisoformat(t) <= datetime.now(timezone.utc)

    def block_fields(obj: dict, err: Exception, what: str) -> dict:
        """Campos para agendar nova tentativa, ou desistir depois de várias execuções bloqueadas."""
        n = int(obj.get("yt_blocks") or 0) + 1
        if n > YT_BLOCK_RETRIES:
            return {"status": "error", "step": None, "next_try_at": None, "yt_blocks": 0, "run_url": RUN_URL,
                    "error": (f"O YouTube bloqueou os servidores do GitHub em {n - 1} execuções seguidas. "
                              "Tente de novo mais tarde ou rode no seu PC (runner self-hosted, veja o README).\n\n"
                              + str(err))[:1500]}
        retry = (datetime.now(timezone.utc) + YT_BLOCK_WAIT).replace(microsecond=0).isoformat()
        return {"error": None, "yt_blocks": n, "next_try_at": retry, "run_url": RUN_URL,
                "step": (f"O YouTube bloqueou o servidor do GitHub ao {what}; vai tentar de novo sozinho em "
                         f"cerca de 1 hora (tentativa {n} de {YT_BLOCK_RETRIES})")}

    # 1) Gerar os cortes aprovados primeiro (são rápidos)
    while not out_of_time() and not yt_blocked:
        todo = [(j, c) for j in load_jobs()["items"] for c in j.get("clips") or []
                if c.get("status") == "approved" and due(c)]
        if not todo:
            break
        job, clip = todo[0]
        try:
            render(job, clip)
        except Exception as e:  # noqa: BLE001
            if is_block(e, job):
                traceback.print_exc()
                yt_blocked = True
                f = block_fields(clip, e, "baixar o trecho")
                if "status" in f:
                    failures += 1
                else:
                    f["status"] = "approved"
                set_clip(job["id"], clip["id"], f"{job['id']}/{clip['id']} bloqueado pelo YouTube", **f)
                continue
            traceback.print_exc()
            failures += 1
            set_clip(job["id"], clip["id"], f"{job['id']}/{clip['id']} -> error", status="error", step=None,
                     error=str(e)[:1500], run_url=RUN_URL)

    # 1a) Preparar o original dos cortes prontos marcados no site
    for job, clip in [(j, c) for j in load_jobs()["items"] for c in j.get("clips") or []
                      if (c.get("original") or {}).get("status") == "pending" and due(c["original"])]:
        if out_of_time() or yt_blocked:
            break
        try:
            render_original(job, clip)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            if is_block(e, job):
                yt_blocked = True
                f = block_fields(clip["original"], e, "baixar o original")
            else:
                f = {"status": "error", "step": None, "error": str(e)[:1500], "run_url": RUN_URL}
            failures += f.get("status") == "error"
            set_clip(job["id"], clip["id"], f"{job['id']}/{clip['id']} original não saiu", original={**clip["original"], **f})

    # 1b) Publicar como Reel no Facebook os cortes prontos marcados no site
    for job, clip in [(j, c) for j in load_jobs()["items"] for c in j.get("clips") or []
                      if (c.get("fb_reel") or {}).get("status") == "pending"]:
        if out_of_time():
            break
        try:
            publish_reel(job, clip)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            set_clip(job["id"], clip["id"], f"{job['id']}/{clip['id']} reel -> error",
                     fb_reel={"status": "error", "error": str(e)[:1500], "run_url": RUN_URL})

    # 1c) Procurar a câmera em vídeos analisados antes da detecção existir (botão do site)
    # (também os já analisados que nunca passaram pela detecção)
    for job in [j for j in load_jobs()["items"] if j.get("status") == "ready"
                and (j.get("cam_status") == "pending" or "cam_status" not in j)]:
        if out_of_time() or yt_blocked:
            break
        try:
            find_camera_only(job)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            if is_block(e, job):
                yt_blocked = True
                set_job(job["id"], f"{job['id']} camera bloqueada", cam_status="pending",
                        cam_error="O YouTube bloqueou o servidor; tento de novo na próxima execução.")
                continue
            failures += 1
            set_job(job["id"], f"{job['id']} camera -> error", cam_status="error", cam_error=str(e)[:500])

    # 2) Analisar vídeos novos
    for job in [j for j in load_jobs()["items"] if j.get("status") == "new" and due(j)]:
        if out_of_time() or yt_blocked:
            break
        try:
            analyze(job)
        except Exception as e:  # noqa: BLE001
            if is_block(e, job):
                traceback.print_exc()
                yt_blocked = True
                f = block_fields(job, e, "baixar o áudio")
                if "status" in f:
                    failures += 1
                else:
                    f["status"] = "new"
                set_job(job["id"], f"{job['id']} bloqueado pelo YouTube", **f)
                continue
            traceback.print_exc()
            failures += 1
            set_job(job["id"], f"{job['id']} -> error", status="error", step=None, error=str(e)[:1500],
                    run_url=RUN_URL)

    # Cortes aprovados enquanto analisava ficam para a próxima execução (o push do site já disparou outra)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
