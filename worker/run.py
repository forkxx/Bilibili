"""Processa a fila em queue/queue.json (os enviados já resolvidos ficam em queue/sent.json).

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
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path

import due
import game_prefix
import notify
import queue_store
from watchdog import Stalled, YdlLogger, beat, run_watched

ROOT = Path(__file__).resolve().parent.parent
CATALOG_REL = "queue/catalog.json"
CATALOG_PATH = ROOT / CATALOG_REL
# Quantos vídeos listar por aba de canal/playlist no "Catálogo antigo"
CATALOG_MAX = int(os.environ.get("CATALOG_MAX", "500"))

# Limites da Bilibili
TITLE_MAX = 80
DESC_MAX = 2000
TAG_MAX_COUNT = 12
TAG_MAX_LEN = 20
# dtime (publicação agendada) precisa estar entre 2h e 15 dias depois do envio
DTIME_MIN = timedelta(hours=2, minutes=15)  # margem para a duração do upload
DTIME_MAX = timedelta(days=15) - timedelta(hours=1)

# Bloqueio do YouTube: quantas execuções tentar e quanto esperar entre elas.
# Cada execução do Actions costuma cair numa máquina com outro IP.
YT_BLOCK_RETRIES = int(os.environ.get("YT_BLOCK_RETRIES", "6"))
YT_BLOCK_WAIT = timedelta(minutes=int(os.environ.get("YT_BLOCK_WAIT_MIN", "40")))

# Bilibili recusou o envio por excesso de envios seguidos (código 21566, "投稿过于频繁").
# Na prática libera em poucos minutos; o vídeo volta para a fila e tenta de novo sozinho.
BILI_RATE_RETRIES = int(os.environ.get("BILI_RATE_RETRIES", "8"))
BILI_RATE_WAIT = timedelta(minutes=int(os.environ.get("BILI_RATE_WAIT_MIN", "30")))
BILI_RATE_MARKERS = ("21566", "投稿过于频繁")


class BiliRateLimited(RuntimeError):
    """A Bilibili recusou o envio por excesso de envios num curto intervalo (21566)."""


# Não envia de novo se já houver na Bilibili um vídeo com o mesmo título enviado nesse intervalo
DUPLICATE_WINDOW_HOURS = float(os.environ.get("DUPLICATE_WINDOW_HOURS", "24"))
# Quantas páginas (de 20) da lista de envios da Bilibili ler para achar vídeos repetidos
BILI_INDEX_PAGES = int(os.environ.get("BILI_INDEX_PAGES", "100"))

# Tempo máximo de execução antes de parar de pegar novos itens (job do Actions = 6h)
TIME_BUDGET = timedelta(hours=float(os.environ.get("TIME_BUDGET_HOURS", "5")))
START = datetime.now(timezone.utc)

WORK = Path(os.environ.get("WORK_DIR") or tempfile.mkdtemp(prefix="yt2bili-"))
# Pasta que sobrevive entre execuções (runner no seu PC): guarda o vídeo baixado até o envio dar certo, para
# uma nova tentativa continuar o download de onde parou ou reaproveitar o arquivo inteiro.
VIDEO_CACHE = Path(os.path.expanduser(os.environ["VIDEO_CACHE_DIR"])) if os.environ.get("VIDEO_CACHE_DIR", "").strip() else None
VIDEO_CACHE_DAYS = int(os.environ.get("VIDEO_CACHE_DAYS", "7"))
RUN_URL = os.environ.get("RUN_URL", "")
# Este processo só adianta o download do próximo vídeo (veja a classe Prefetch): não mexe na fila nem no git
PREFETCHING = "--prefetch" in sys.argv
# Minutos sem nenhum sinal de vida do yt-dlp (log ou progresso) até considerar o download travado
YTDL_STALL = 60 * float(os.environ.get("YTDL_STALL_MIN") or "15")
YTDL_STALL_TRIES = 2


def log(*a):
    print(*a, flush=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


# ---------------------------------------------------------------- git / fila

def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def load_queue() -> dict:
    """A fila inteira: o que falta (queue.json) e os enviados (sent.json)."""
    return queue_store.load(ROOT)


def write_queue(data: dict) -> None:
    queue_store.write(data, ROOT)


def sync_queue() -> None:
    """Atualiza a cópia local da fila para a versão mais nova do repositório.

    Importante: uma execução pode ter ficado esperando outra terminar (concurrency)
    e o checkout dela fica velho. Sem isso, um vídeo já enviado pela execução
    anterior ainda apareceria como "Aprovado" e seria enviado de novo.
    """
    if os.environ.get("NO_PUSH") == "1":
        return
    git("fetch", "--quiet", "origin")
    git("reset", "--quiet", "--hard", "origin/" + os.environ.get("BRANCH", "main"))


def update_item(item_id: str, expect: tuple[str, ...] | None = None, **fields) -> dict | None:
    """Aplica `fields` ao item na versão mais recente da fila e faz push.

    Sempre parte do estado remoto mais novo para não sobrescrever edições feitas
    pelo site enquanto o worker rodava. Com `expect`, só grava se o status atual
    (no remoto) for um dos esperados; senão não muda nada e retorna None.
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
        if expect and item.get("status") not in expect:
            log(f"Item {item_id} está '{item.get('status')}' (esperado {'/'.join(expect)}); não mexi.")
            return None
        old = dict(item)
        item.update(fields)
        write_queue(data)
        if not push:
            return item
        git("add", queue_store.QUEUE_REL, queue_store.SENT_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return item
        git("commit", "--quiet", "-m", f"fila: {item_id} -> {item.get('status')}")
        r = git("push", "--quiet", "origin", "HEAD:" + os.environ.get("BRANCH", "main"), check=False)
        if r.returncode == 0:
            notify.item_changed(old, item)  # aviso no celular, se estiver configurado
            return item
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar a fila no repositório")


def current(item_id: str) -> dict | None:
    return next((i for i in load_queue()["items"] if i.get("id") == item_id), None)


def update_json(rel: str, fn, message: str) -> bool:
    """Lê `rel` na versão mais nova do repositório, aplica fn(data) e faz push.

    Se fn devolver False, não grava nada. Repete em caso de conflito.
    """
    path = ROOT / rel
    push = os.environ.get("NO_PUSH") != "1"
    for attempt in range(6):
        if push:
            git("fetch", "--quiet", "origin")
            git("reset", "--quiet", "--hard", "origin/" + os.environ.get("BRANCH", "main"))
        try:
            data = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError):
            data = {}
        if fn(data) is False:
            return False
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")
        if not push:
            return True
        git("add", rel)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return True
        git("commit", "--quiet", "-m", message)
        r = git("push", "--quiet", "origin", "HEAD:" + os.environ.get("BRANCH", "main"), check=False)
        if r.returncode == 0:
            return True
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError(f"Não consegui gravar {rel} no repositório")


# ---------------------------------------------------------------- progresso

class Progress:
    """Publica o progresso em progress.json numa branch separada ("status").

    Cada atualização substitui a branch por um único commit sem histórico, para
    não encher a main de commits. O site lê esse arquivo a cada poucos segundos.
    """

    BRANCH = "status"
    INTERVAL = 6  # segundos entre atualizações

    def __init__(self) -> None:
        self.repo = os.environ.get("GITHUB_REPOSITORY", "")
        self.token = os.environ.get("GITHUB_TOKEN", "")
        self.enabled = bool(self.repo and self.token) and os.environ.get("NO_PUSH") != "1"
        self.last = 0.0
        self.failures = 0
        self.file: Path | None = None  # no processo que adianta o download, o progresso vai para este arquivo

    def _api(self, method: str, path: str, body: dict | None = None):
        import requests

        r = requests.request(
            method,
            f"https://api.github.com/repos/{self.repo}{path}",
            json=body,
            headers={"Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json"},
            timeout=15,
        )
        return r

    def publish(self, data: dict, force: bool = False) -> None:
        if self.file:
            tmp = self.file.with_suffix(".tmp")
            tmp.write_text(json.dumps(data), "utf-8")
            tmp.replace(self.file)
            return
        if not self.enabled or self.failures >= 5:
            return
        now = time.monotonic()
        if not force and now - self.last < self.INTERVAL:
            return
        self.last = now
        data = {**data, "updated_at": now_iso()}
        ahead = NEXT.progress()
        if ahead and data.get("id") and ahead["id"] != data["id"]:
            data["next"] = ahead  # o próximo vídeo, que já está baixando enquanto este sobe
        try:
            tree = self._api("POST", "/git/trees", {"tree": [{
                "path": "progress.json", "mode": "100644", "type": "blob",
                "content": json.dumps(data, ensure_ascii=False, indent=2),
            }]})
            tree.raise_for_status()
            commit = self._api("POST", "/git/commits", {
                "message": "progresso", "tree": tree.json()["sha"], "parents": [],
            })
            commit.raise_for_status()
            sha = commit.json()["sha"]
            r = self._api("PATCH", f"/git/refs/heads/{self.BRANCH}", {"sha": sha, "force": True})
            if r.status_code == 422 or r.status_code == 404:
                r = self._api("POST", "/git/refs", {"ref": f"refs/heads/{self.BRANCH}", "sha": sha})
            r.raise_for_status()
            self.failures = 0
        except Exception as e:  # noqa: BLE001
            self.failures += 1
            log(f"Aviso: não consegui publicar o progresso ({e})")

    def clear(self) -> None:
        self.publish({"id": None}, force=True)


PROGRESS = Progress()


# ---------------------------------------------------------------- espaço em disco e download adiantado

# Folga além do vídeo; sem saber o tamanho, garante espaço para um vídeo grande
DISK_MARGIN = 5_000_000_000
DISK_UNKNOWN = 25_000_000_000
DISK_JUNK = ["/usr/share/dotnet", "/usr/local/lib/android", "/opt/ghc", "/opt/hostedtoolcache/CodeQL"]


def ensure_space(dest: Path, video_bytes: int = 0) -> None:
    """Só apaga os programas que vêm no servidor do GitHub se o vídeo não couber (apagar leva mais de 1 minuto)."""
    if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        return
    # vídeo e áudio separados + o arquivo final juntado
    need = int(video_bytes * 2.2) + DISK_MARGIN if video_bytes else DISK_UNKNOWN
    free = shutil.disk_usage(dest).free
    if free >= need:
        return
    log(f"[disco] {fmt_gb(free)} livres e o vídeo precisa de {fmt_gb(need)}; liberando espaço")
    for d in DISK_JUNK:
        if Path(d).exists():
            subprocess.run(["sudo", "rm", "-rf", d], check=False)
            beat()
        if shutil.disk_usage(dest).free >= need:
            break
    log(f"[disco] agora há {fmt_gb(shutil.disk_usage(dest).free)} livres")


class Prefetch:
    """Baixa o próximo aprovado enquanto o atual sobe para a Bilibili (o envio continua um por vez).

    Roda como outro processo (`run.py --prefetch`), que só baixa: não toca na fila, no git nem no progress.json.
    Se der errado, nada se perde: o vídeo é baixado de novo, do jeito normal, quando chegar a vez dele.
    """

    def __init__(self) -> None:
        self.proc: subprocess.Popen | None = None
        self.item_id: str | None = None
        self.tried: set[str] = set()

    @property
    def dir(self) -> Path:
        return WORK / "adiantado"

    def start(self, current_id: str) -> None:
        if PREFETCHING or os.environ.get("PREFETCH") == "0":
            return
        if self.proc and self.proc.poll() is not None:
            self.item_id = self.proc = None  # já terminou, mas a vez dele não chegou (ex.: voltou a rascunho)
        if self.item_id:
            return
        try:
            # A cópia local da fila acabou de ser atualizada pelo update_item do envio atual
            item = next((i for i in load_queue()["items"] if i.get("status") == "ready" and i.get("id") != current_id
                         and i["id"] not in self.tried and schedule_decision(i)[0]), None)
            if not item:
                return
            dest = video_dir(item["id"])
            if cached_video(dest):
                return
            self.tried.add(item["id"])
            shutil.rmtree(self.dir, ignore_errors=True)
            self.dir.mkdir(parents=True)
            (self.dir / "item.json").write_text(json.dumps(item, ensure_ascii=False), "utf-8")
            env = {**os.environ, "WORK_DIR": str(self.dir), "PREFETCH_DEST": str(dest), "NO_PUSH": "1"}
            self.proc = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--prefetch"], env=env,
                                         start_new_session=True)
            self.item_id = item["id"]
            log(f"[adiantar] baixando {item['id']} enquanto {current_id} sobe")
        except Exception:  # noqa: BLE001
            traceback.print_exc()

    def progress(self) -> dict | None:
        if not self.item_id:
            return None
        try:
            d = json.loads((self.dir / "progress.json").read_text("utf-8"))
        except (OSError, ValueError):
            d = {}
        return {**d, "id": self.item_id, "phase": "download"}

    def wait(self, item_id: str) -> None:
        """Chegou a vez de `item_id`: se ele está sendo adiantado, espera terminar mostrando o progresso dele."""
        if self.item_id != item_id or not self.proc:
            return
        while self.proc.poll() is None:
            time.sleep(1)
            data = self.progress()
            if data and data.get("percent") is not None:
                PROGRESS.publish(data)
        log(f"[adiantar] download de {item_id} terminou (código {self.proc.returncode})")
        self.item_id = self.proc = None

    def stop(self) -> None:
        """Encerra o que estiver baixando (fim da execução)."""
        if self.proc and self.proc.poll() is None:
            log(f"[adiantar] parando o download de {self.item_id}")
            self._signal(signal.SIGTERM)
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self._signal(signal.SIGKILL)
        self.item_id = self.proc = None

    def _signal(self, sig: int) -> None:
        try:
            os.killpg(self.proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            pass


NEXT = Prefetch()


def prefetch_main() -> int:
    """Processo filho do Prefetch: baixa o vídeo do item.json e marca como completo."""
    # O download em si roda em outro grupo de processos (watchdog); ao ser encerrado, sai pelo finally e o derruba
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    item = json.loads((WORK / "item.json").read_text("utf-8"))
    dest = Path(os.environ["PREFETCH_DEST"])
    dest.mkdir(parents=True, exist_ok=True)
    PROGRESS.file = WORK / "progress.json"
    t0 = time.monotonic()
    video, thumb = download(item, dest)
    mark_complete(item, dest, video, thumb, time.monotonic() - t0)
    return 0


def net_tx_bytes() -> int:
    """Bytes enviados por todas as placas de rede (menos loopback)."""
    total = 0
    for p in glob.glob("/sys/class/net/*/statistics/tx_bytes"):
        if "/lo/" in p:
            continue
        try:
            total += int(Path(p).read_text().strip())
        except (OSError, ValueError):
            pass
    return total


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
        # Se um pedaço do vídeo não baixar nem depois das tentativas, para com erro em vez de pular
        # (pular deixava o yt-dlp horas "baixando" e geraria um vídeo com buracos)
        "skip_unavailable_fragments": False,
        # Só IPv4: o runner do GitHub não tem rota IPv6 e o servidor de vídeo do YouTube às vezes
        # responde por IPv6 ("[Errno 101] Network is unreachable" em todas as tentativas)
        "source_address": "0.0.0.0",
        # Cada linha de log conta como sinal de vida para o watchdog (worker/watchdog.py)
        "logger": YdlLogger(),
    }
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


# ---------------------------------------------------------------- etapa 1: info

def fetch_info(item: dict) -> None:
    import yt_dlp

    from ytdl import run_with_fallbacks

    log(f"[info] {item['id']} {item['url']}")
    if item.get("file_url"):
        # Vídeo montado no Editor do site: não há nada para ler no YouTube
        cur = current(item["id"]) or item
        title = (cur.get("title") or (cur.get("yt") or {}).get("title") or "Sem título")[:TITLE_MAX]
        update_item(item["id"], status="ready" if cur.get("auto_approve") else "draft", error=None,
                    title=title, desc=cur.get("desc") or title)
        return

    def extract(o: dict) -> dict:
        with yt_dlp.YoutubeDL(o) as ydl:
            return ydl.extract_info(item["url"], download=False)

    info = watched(lambda: run_with_fallbacks(ydl_base_opts(), extract, log=log),
                   item["id"], "buscando os dados no YouTube")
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
        "width": info.get("width"),
        "channel": info.get("channel") or info.get("uploader") or "",
        "upload_date": info.get("upload_date"),
    }
    cur = current(item["id"]) or item
    status = "ready" if cur.get("auto_approve") else "draft"
    fields = {"yt": yt, "status": status, "error": None}
    # Short do YouTube (link /shorts/ ou vídeo vertical curto): mesma fila e mesmo envio, capa montada
    if not cur.get("kind") and is_short_info(item.get("url") or "", yt):
        fields["kind"] = "short"
        cur = {**cur, "kind": "short"}
    # Já está na conta da Bilibili (enviado antes, pela Vitrine ou não)? Então não sobe sozinho
    if not cur.get("force_reupload"):
        try:
            dup = bili_match(yt["id"], yt["title"], yt["duration"])
        except Exception as e:  # noqa: BLE001
            dup = None
            log(f"[bilibili] não consegui conferir repetidos: {e}")
        if dup:
            log(f"[duplicado] {item['id']} já está na Bilibili como {dup}; fica como rascunho")
            fields.update(status="draft", auto_approve=False, dup_bvid=dup)
    # Só preenche o que você ainda não editou
    # Padrão: título do YouTube, descrição igual ao título e tags vazias
    yt_title = clean_short_title(yt["title"]) if cur.get("kind") == "short" else yt["title"]
    title = cur.get("title") or game_prefix.fit_title(game_prefix.apply(yt_title), TITLE_MAX)
    if not cur.get("title"):
        fields["title"] = title
    if not cur.get("desc"):
        fields["desc"] = title
    elif game_prefix.apply(cur["desc"]) != cur["desc"]:
        fields["desc"] = game_prefix.apply(cur["desc"])
    update_item(item["id"], **fields)


SHORT_MAX_SEC = 180  # o YouTube aceita Shorts de até 3 minutos


def is_short_info(url: str, yt: dict) -> bool:
    if "/shorts/" in url:
        return True
    w, h, dur = yt.get("width") or 0, yt.get("height") or 0, yt.get("duration") or 0
    return bool(w and h and h > w and 0 < dur <= SHORT_MAX_SEC)


def clean_short_title(title: str) -> str:
    """Tira as hashtags #shorts/#short do título do YouTube (não fazem sentido na Bilibili)."""
    return re.sub(r"\s{2,}", " ", re.sub(r"(^|\s)#shorts?\b", " ", title or "", flags=re.I)).strip() or (title or "")


# ---------------------------------------------------------------- etapa 2: upload

def schedule_decision(item: dict) -> tuple[bool, int | None, str]:
    """Retorna (pode_enviar_agora, dtime, motivo)."""
    retry_at = parse_dt(item.get("next_try_at"))
    if retry_at and retry_at > datetime.now(timezone.utc):
        return False, None, item.get("step") or "aguardando para tentar de novo"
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


def download_file(item: dict, dest: Path) -> tuple[Path, Path | None]:
    """Vídeo pronto do Editor do site (MP4 na release "editor" do repositório) e a capa sugerida."""
    import urllib.request

    video = dest / "video.mp4"
    log(f"[download] {item['file_url']}")
    req = urllib.request.Request(item["file_url"], headers={"User-Agent": "Mozilla/5.0"})
    started = time.time()
    with urllib.request.urlopen(req, timeout=120) as r, open(video, "wb") as fh:
        total = int(r.headers.get("Content-Length") or 0)
        ensure_space(dest, total)
        got = 0
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            fh.write(b)
            got += len(b)
            speed = got / max(0.1, time.time() - started)
            PROGRESS.publish({
                "id": item["id"], "phase": "download", "label": "Baixando o vídeo do Editor",
                "percent": round(min(99.9, 100.0 * got / total), 1) if total else None,
                "done_bytes": got, "total_bytes": total or None, "speed": speed,
                "eta": int((total - got) / speed) if total and speed else None,
            })
    PROGRESS.publish({"id": item["id"], "phase": "download", "label": "Download concluído", "percent": 100}, force=True)
    thumb = None
    if item.get("thumb_url"):
        try:
            t = dest / "thumb.jpg"
            with urllib.request.urlopen(urllib.request.Request(item["thumb_url"], headers={"User-Agent": "Mozilla/5.0"}),
                                        timeout=60) as r:
                t.write_bytes(r.read())
            thumb = t
        except Exception as e:  # noqa: BLE001
            log(f"[capa] não consegui baixar a capa do Editor: {e}")
    return video, thumb


def watched(fn, item_id: str, what: str):
    """Roda uma etapa do yt-dlp com watchdog: se travar, tenta de novo e depois dá um erro claro."""
    for n in range(1, YTDL_STALL_TRIES + 1):
        try:
            return run_watched(fn, YTDL_STALL, log=log)
        except Stalled as e:
            log(f"[watchdog] {what} travou na tentativa {n}/{YTDL_STALL_TRIES}: {e}")
            if n == YTDL_STALL_TRIES:
                raise RuntimeError(
                    f"O YouTube travou ({what}): {e}, em {YTDL_STALL_TRIES} tentativas, e o envio foi interrompido "
                    "para não prender a fila. Clique em Tentar de novo; se repetir, o YouTube pode estar "
                    "limitando os servidores do GitHub.") from None
            cur = current(item_id) or {}
            if not PREFETCHING and cur.get("status") in ("new", "uploading"):
                update_item(item_id, step=f"{what}: travou, tentando de novo ({n + 1}/{YTDL_STALL_TRIES})")


def download(item: dict, dest: Path) -> tuple[Path, Path | None]:
    if item.get("file_url"):
        return download_file(item, dest)
    import yt_dlp
    from yt_dlp.postprocessor.common import PostProcessor

    # Tamanho total esperado (vídeo + áudio), capturado antes do download começar
    state = {"expected": 0, "done_files": {}, "current": None}

    class SizeProbe(PostProcessor):
        def run(self, info):
            fmts = info.get("requested_formats") or [info]
            state["expected"] = sum(int(f.get("filesize") or f.get("filesize_approx") or 0) for f in fmts)
            state["parts"] = len(fmts)
            ensure_space(dest, state["expected"])
            return [], info

    def hook(d: dict) -> None:
        name = d.get("filename") or ""
        # Sinal de vida para o watchdog só quando chegam bytes novos
        got_now = int(d.get("downloaded_bytes") or 0)
        if d.get("status") == "finished" or got_now > state.setdefault("seen", {}).get(name, -1):
            state["seen"][name] = got_now
            beat()
        if d.get("status") == "finished":
            state["done_files"][name] = int(d.get("total_bytes") or d.get("downloaded_bytes") or 0)
            return
        if d.get("status") != "downloading":
            return
        got = int(d.get("downloaded_bytes") or 0)
        file_total = int(d.get("total_bytes") or d.get("total_bytes_estimate") or 0)
        done = sum(v for k, v in state["done_files"].items() if k != name)
        expected = state["expected"]
        if expected and done + got <= expected * 1.1:
            total = expected
        else:
            total = done + file_total
        percent = min(99.9, 100.0 * (done + got) / total) if total else None
        part = len(state["done_files"]) + 1
        PROGRESS.publish({
            "id": item["id"],
            "phase": "download",
            "label": "Baixando do YouTube" + (f" (parte {part}/{state.get('parts')})" if state.get("parts", 1) > 1 else ""),
            "percent": round(percent, 1) if percent is not None else None,
            "done_bytes": done + got,
            "total_bytes": total or None,
            "speed": d.get("speed"),
            "eta": d.get("eta"),
        })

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
            "progress_hooks": [hook],
            "noprogress": True,
        }
    )
    from ytdl import run_with_fallbacks

    log(f"[download] {item['url']}")

    def dl(o: dict) -> None:
        with yt_dlp.YoutubeDL(o) as ydl:
            ydl.add_post_processor(SizeProbe(ydl), when="before_dl")
            ret = ydl.download([item["url"]])
        if ret:
            raise yt_dlp.utils.DownloadError("yt-dlp não conseguiu baixar o vídeo")

    def cleanup() -> None:
        state.update({"expected": 0, "done_files": {}, "seen": {}})
        for p in dest.glob("video.*"):
            p.unlink(missing_ok=True)

    watched(lambda: run_with_fallbacks(opts, dl, log=log, before_retry=cleanup), item["id"], "baixando do YouTube")
    PROGRESS.publish({"id": item["id"], "phase": "download", "label": "Download concluído", "percent": 100}, force=True)
    videos = [
        Path(p)
        for p in glob.glob(str(dest / "video.*"))
        if not p.endswith((".part", ".ytdl", ".jpg", ".webp", ".png"))
    ]
    if not videos:
        raise RuntimeError("yt-dlp terminou mas o arquivo de vídeo não foi encontrado")
    thumbs = sorted(glob.glob(str(dest / "thumb.*")))
    return videos[0], Path(thumbs[0]) if thumbs else None


def run_upload(item_id: str, kwargs: dict, size: int) -> None:
    """Roda o upload num processo separado e mede o progresso pelos bytes enviados pela rede.

    O biliup não informa progresso para o Python, então o percentual é estimado
    pelo tráfego de saída da máquina (no runner do GitHub, praticamente só o upload).
    """
    args_file = WORK / f"{item_id}-upload.json"
    err_file = WORK / f"{item_id}-upload.err"
    args_file.write_text(json.dumps(kwargs, ensure_ascii=False), "utf-8")
    err_file.unlink(missing_ok=True)
    child = Path(__file__).with_name("upload_child.py")
    tx0 = net_tx_bytes()
    t0 = last_t = time.monotonic()
    last_tx = tx0
    speed = None
    proc = subprocess.Popen([sys.executable, str(child), str(args_file), str(err_file)])
    while True:
        try:
            proc.wait(timeout=3)
            break
        except subprocess.TimeoutExpired:
            pass
        tx = net_tx_bytes()
        now = time.monotonic()
        sent = max(0, tx - tx0)
        inst = (tx - last_tx) / max(0.001, now - last_t)
        speed = inst if speed is None else 0.7 * speed + 0.3 * inst
        last_tx, last_t = tx, now
        percent = min(99.0, 100.0 * sent / size) if size else None
        eta = (size - sent) / speed if speed and size and sent < size else None
        PROGRESS.publish({
            "id": item_id,
            "phase": "upload",
            "label": "Enviando para a Bilibili",
            "percent": round(percent, 1) if percent is not None else None,
            "done_bytes": min(sent, size) if size else sent,
            "total_bytes": size or None,
            "speed": speed,
            "eta": eta,
            "elapsed": now - t0,
        })
    args_file.unlink(missing_ok=True)
    if proc.returncode != 0:
        msg = err_file.read_text("utf-8").strip() if err_file.exists() else ""
        raise RuntimeError(msg or f"upload terminou com código {proc.returncode}")


# Linhas (CDNs) de upload da Bilibili para tentar quando a conexão cai.
# None = escolha automática do biliup (a mais rápida no teste); depois, alternativas fora da China.
UPLOAD_LINES: list[str | None] = [None, "Alia", "Txa", "Bda2", "Tx"]
UPLOAD_NET_ERRORS = ("error sending request", "connection closed", "connection reset", "timed out",
                     "timeout", "broken pipe", "Connection refused", "dns error", "operation timed out")


def submit_channels() -> list[str | None]:
    """Interfaces de envio (submit) a tentar, em ordem.

    O 21566 ("投稿过于频繁") costuma barrar só a interface app (o padrão do biliup); a web
    aceita na hora o mesmo vídeo com o mesmo login. Por isso a web vem primeiro.
    BILIBILI_SUBMIT escolhe outra para começar."""
    first = (os.environ.get("BILIBILI_SUBMIT") or "").strip().lower() or "web"
    order: list[str | None] = [first]
    for ch in ("web", "bcutandroid", "app"):
        if ch not in order:
            order.append(ch)
    return order


def run_upload_any_channel(item_id: str, kwargs: dict, size: int) -> None:
    """Envia; se a Bilibili recusar com 21566, tenta as outras interfaces de envio.

    Com o 21566 nada é criado na Bilibili, então reenviar por outra interface não duplica."""
    rate_errors: list[str] = []
    for ch in submit_channels():
        kw = dict(kwargs)
        if ch:
            kw["submit"] = ch
        name = ch or "app"
        if rate_errors:
            log(f"[upload] tentando pela interface de envio {name}")
            update_item(item_id, step=f"a Bilibili recusou por excesso de envios; tentando pela interface {name}")
        try:
            run_upload(item_id, kw, size)
            if rate_errors:
                log(f"[upload] interface {name} aceitou o envio")
            return
        except RuntimeError as e:
            msg = str(e)
            if not any(k in msg for k in BILI_RATE_MARKERS):
                raise
            log(f"[upload] interface {name} recusou (21566)")
            rate_errors.append(f"{name}: {msg}")
    raise BiliRateLimited("A Bilibili recusou por excesso de envios em todas as interfaces:\n" + "\n".join(rate_errors))


def upload_with_retries(item_id: str, kwargs: dict, size: int, cookie_file: str, title: str) -> None:
    """Envia, e se a conexão com a Bilibili cair tenta de novo por outras linhas (CDNs).

    Uma queda durante o envio das partes não publica nada (o vídeo só aparece no
    painel quando o envio termina e o formulário é submetido). Mesmo assim, antes de
    cada nova tentativa confere se o vídeo já apareceu na Bilibili, para não duplicar.
    """
    errors: list[str] = []
    for n, line in enumerate(UPLOAD_LINES, 1):
        kw = dict(kwargs)
        label = "linha automática" if line is None else f"linha {line}"
        if line is not None:
            kw["line"] = line
            kw["limit"] = 2  # menos conexões simultâneas nas novas tentativas
        if n > 1:
            existing = find_bvid(cookie_file, title, max_age_hours=2, exclude=used_bvids(item_id))
            if existing:
                log(f"[upload] o vídeo já apareceu na Bilibili ({existing}); não vou reenviar")
                return
            log(f"[upload] tentativa {n}/{len(UPLOAD_LINES)} pela {label}")
            update_item(item_id, step=f"conexão com a Bilibili caiu; tentando de novo pela {label} ({n}/{len(UPLOAD_LINES)})")
            time.sleep(10)
        PROGRESS.publish({"id": item_id, "phase": "upload",
                          "label": "Enviando para a Bilibili" + (f" ({label})" if n > 1 else ""), "percent": 0}, force=True)
        try:
            run_upload_any_channel(item_id, kw, size)
            return
        except RuntimeError as e:
            msg = str(e)
            errors.append(f"{label}: {msg}")
            log(f"[upload] falhou ({label}): {msg}")
            if isinstance(e, BiliRateLimited):
                raise
            if not any(k.lower() in msg.lower() for k in UPLOAD_NET_ERRORS):
                raise  # erro que não é de rede (login, título, etc.): não adianta repetir
    raise RuntimeError("A conexão com a Bilibili caiu em todas as tentativas de envio. "
                       "Nada foi publicado; pode clicar em Tentar de novo.\n\n" + "\n".join(errors))


def image_size(path: Path) -> tuple[int, int]:
    """Largura e altura (do vídeo ou da imagem) pelo ffprobe; (0, 0) se não der para ler."""
    try:
        r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                            "stream=width,height", "-of", "csv=p=0:s=x", str(path)],
                           check=True, text=True, capture_output=True, timeout=60)
        w, h = r.stdout.strip().splitlines()[0].split("x")[:2]
        return int(w), int(h)
    except Exception:  # noqa: BLE001
        return 0, 0


def vertical_cover(item: dict, yt_thumb: Path | None, video: Path | None, dest: Path) -> str:
    """Capa 16:9 para vídeo vertical: o quadro vertical no meio, sobre ele mesmo ampliado e desfocado.

    A Bilibili mostra a capa em 16:9 na lista e na busca; uma thumb vertical seria cortada ou ganharia faixas.
    Fonte do quadro: thumb do YouTube se já for vertical, senão a versão vertical da thumb do Short
    (oardefault), senão um quadro do próprio vídeo."""
    src = None
    if yt_thumb and yt_thumb.is_file():
        w, h = image_size(yt_thumb)
        if h > w > 0:
            src = yt_thumb
    vid = (item.get("yt") or {}).get("id")
    if src is None and vid:
        try:
            import urllib.request

            p = dest / "thumb-vertical.jpg"
            req = urllib.request.Request(f"https://i.ytimg.com/vi/{vid}/oardefault.jpg", headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                p.write_bytes(r.read())
            w, h = image_size(p)
            if h > w > 0:
                src = p
        except Exception as e:  # noqa: BLE001
            log(f"[capa] thumb vertical do YouTube indisponível: {e}")
    if src is None and video and video.is_file():
        p = dest / "frame.jpg"
        for at in ("1", "0"):
            r = subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-ss", at, "-i", str(video), "-frames:v", "1",
                                "-q:v", "2", str(p)], check=False)
            if r.returncode == 0 and p.is_file() and p.stat().st_size:
                src = p
                break
    if src is None:
        return ""
    out = dest / "cover.jpg"
    flt = ("[0:v]scale=480:270:force_original_aspect_ratio=increase,crop=480:270,boxblur=12:2,"
           "eq=brightness=-0.12,scale=1920:1080,setsar=1[bg];"
           "[0:v]scale=-2:1080,setsar=1[fg];[bg][fg]overlay=(W-w)/2:0")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), "-filter_complex", flt,
                    "-frames:v", "1", "-q:v", "3", str(out)], check=True)
    log(f"[capa] capa 16:9 montada a partir do quadro vertical ({src.name})")
    return str(out)


def prepare_cover(item: dict, yt_thumb: Path | None, dest: Path, video: Path | None = None) -> str:
    cover = item.get("cover") or "youtube"
    if cover == "none":
        return ""
    if cover == "youtube" and video is not None:
        vertical = item.get("kind") == "short"
        if not vertical:
            w, h = image_size(video)
            vertical = h > w > 0
        if vertical:
            try:
                made = vertical_cover(item, yt_thumb, video, dest)
                if made:
                    return made
            except Exception as e:  # noqa: BLE001
                log(f"[capa] não consegui montar a capa do vídeo vertical ({e}); usando a thumb do YouTube")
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


def used_bvids(except_id: str | None = None) -> set[str]:
    """BVs que já pertencem a algum item da fila (menos `except_id`).

    Partidas da mesma série (J1, J2, J3...) costumam ter o mesmo título na Bilibili, então achar o BV
    só pelo título pode devolver o vídeo de outra partida. Quem já tem dono fica de fora.
    """
    try:
        return {i["bvid"] for i in load_queue()["items"] if i.get("bvid") and i.get("id") != except_id}
    except Exception:  # noqa: BLE001
        return set()


def full_title(item: dict) -> str:
    """Título do YouTube (inteiro, com o J1/J2 que o corte em 80 letras às vezes tira) ou o seu."""
    return (item.get("yt") or {}).get("title") or item.get("title") or ""


def other_match_bvids(item: dict) -> set[str]:
    """BVs dos itens da fila que são comprovadamente outra partida (outra duração ou outro J1/J2/J3)."""
    dur = (item.get("yt") or {}).get("duration")
    return {i["bvid"] for i in load_queue()["items"]
            if i.get("bvid") and i.get("id") != item.get("id")
            and game_prefix.other_match(full_title(item), dur, full_title(i), (i.get("yt") or {}).get("duration"))}


def find_bvid(cookie_file: str, title: str, max_age_hours: float | None = None,
              exclude: set[str] | frozenset[str] = frozenset()) -> str | None:
    """Procura na lista de envios da Bilibili um vídeo com esse título. Melhor esforço.

    Com `max_age_hours`, só considera envios feitos nas últimas N horas. BVs em `exclude` são ignorados.
    """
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
            if arc.get("title") != title or arc.get("bvid") in exclude:
                continue
            if max_age_hours is not None:
                ctime = int(arc.get("ctime") or arc.get("ptime") or 0)
                if not ctime or time.time() - ctime > max_age_hours * 3600:
                    continue
            return arc.get("bvid")
    except Exception as e:  # noqa: BLE001
        log(f"Não consegui descobrir o BV automaticamente: {e}")
    return None


def fmt_gb(n: int) -> str:
    return f"{n / 1e9:.1f}".replace(".", ",") + " GB"


def video_dir(item_id: str) -> Path:
    return (VIDEO_CACHE or WORK) / item_id


def mark_complete(item: dict, dest: Path, video: Path, thumb: Path | None, seconds: float | None = None) -> None:
    (dest / "complete.json").write_text(json.dumps({
        "video": video.name, "size": video.stat().st_size, "thumb": thumb.name if thumb else None,
        "url": item.get("file_url") or item.get("url"), "seconds": seconds and round(seconds), "at": now_iso()}), "utf-8")


def cached_video(dest: Path, url: str | None = None) -> tuple[Path, Path | None] | None:
    """Vídeo completo de uma tentativa anterior (marcado por complete.json depois do download)."""
    mark = dest / "complete.json"
    if not mark.exists():
        return None
    try:
        info = json.loads(mark.read_text("utf-8"))
        video = dest / info["video"]
        if url and info.get("url") and info["url"] != url:
            return None  # o link do item mudou depois do download
        if not video.exists() or video.stat().st_size != info.get("size"):
            return None
        thumb = dest / info["thumb"] if info.get("thumb") and (dest / info["thumb"]).exists() else None
        return video, thumb
    except Exception:  # noqa: BLE001
        return None


def partial_bytes(dest: Path) -> int:
    """Bytes já baixados numa tentativa interrompida (arquivos .part do yt-dlp e partes já prontas)."""
    return sum(p.stat().st_size for p in dest.glob("video.*") if p.is_file() and not p.name.endswith(".ytdl"))


def prune_video_cache() -> None:
    """Apaga da pasta de cache o que não vai mais ser enviado (ou que está lá há muitos dias)."""
    if not VIDEO_CACHE or not VIDEO_CACHE.exists():
        return
    keep = {i["id"] for i in load_queue()["items"] if i.get("status") in ("ready", "uploading", "error")}
    limit = time.time() - VIDEO_CACHE_DAYS * 86400
    for d in VIDEO_CACHE.iterdir():
        if d.is_dir() and (d.name not in keep or d.stat().st_mtime < limit):
            log(f"[cache] apagando {d.name}")
            shutil.rmtree(d, ignore_errors=True)


def upload(item: dict, dtime: int | None) -> None:
    item_id = item["id"]
    if due.BILIBILI_PAUSED:
        raise RuntimeError("O envio para a Bilibili está pausado (BILIBILI_PAUSED em worker/due.py).")
    dest = video_dir(item_id)
    dest.mkdir(parents=True, exist_ok=True)
    ok = False
    try:
        cookie_file = bilibili_cookie_file()
        # Trava: só envia se o item ainda estiver "ready" no repositório (evita envio duplo)
        claimed = update_item(item_id, expect=("ready",), status="uploading", error=None,
                              step="baixando o vídeo do Editor" if item.get("file_url") else "baixando do YouTube",
                              run_url=RUN_URL)
        if claimed is None:
            return
        item = claimed
        # Segurança extra: se já existe na Bilibili um envio recente com o mesmo título, não envia de novo
        title_check = game_prefix.apply(item.get("title") or item.get("yt", {}).get("title") or "")[:TITLE_MAX]
        # (partidas da mesma série podem ter o mesmo título: a duração e o J1/J2/J3 mostram que é outra)
        existing = find_bvid(cookie_file, title_check, max_age_hours=DUPLICATE_WINDOW_HOURS,
                             exclude=other_match_bvids(item)) if title_check else None
        if existing and not item.get("force_reupload"):
            log(f"[duplicado] já existe {existing} com o mesmo título enviado nas últimas "
                f"{DUPLICATE_WINDOW_HOURS}h; não vou enviar de novo")
            update_item(item_id, status="done", step=None, error=None, bvid=existing,
                        uploaded_at=item.get("uploaded_at") or now_iso(),
                        note=f"Já havia um envio recente com este título ({existing}); não foi enviado de novo.")
            return
        took: dict = {}  # segundos de cada etapa: o site usa para dizer a que horas os próximos ficam prontos
        ahead = NEXT.item_id == item_id
        NEXT.wait(item_id)
        cached = cached_video(dest, item.get("file_url") or item.get("url"))
        if cached and (ahead or item_id in NEXT.tried):
            video, yt_thumb = cached
            took["download"] = json.loads((dest / "complete.json").read_text("utf-8")).get("seconds")
            log(f"[adiantar] {item_id} já estava baixado ({fmt_gb(video.stat().st_size)})")
            PROGRESS.publish({"id": item_id, "phase": "download", "label": "Vídeo já baixado", "percent": 100}, force=True)
        elif cached:
            video, yt_thumb = cached
            size = video.stat().st_size
            log(f"[cache] reaproveitando o download da tentativa anterior ({fmt_gb(size)})")
            update_item(item_id, resumed={"kind": "reused", "bytes": size, "at": now_iso()},
                        step=f"download reaproveitado da tentativa anterior ({fmt_gb(size)})")
            PROGRESS.publish({"id": item_id, "phase": "download", "label": "Download reaproveitado", "percent": 100}, force=True)
        else:
            if not VIDEO_CACHE and dest.exists():
                shutil.rmtree(dest, ignore_errors=True)  # sobra de um download adiantado que falhou
                dest.mkdir(parents=True, exist_ok=True)
            got = partial_bytes(dest) if VIDEO_CACHE else 0
            if got > 50_000_000:
                log(f"[cache] continuando o download de onde parou ({fmt_gb(got)} já baixados)")
                update_item(item_id, resumed={"kind": "partial", "bytes": got, "at": now_iso()},
                            step=f"continuando o download de onde parou ({fmt_gb(got)} já baixados)")
            t0 = time.monotonic()
            video, yt_thumb = download(item, dest)
            took["download"] = round(time.monotonic() - t0)
            if VIDEO_CACHE:
                mark_complete(item, dest, video, yt_thumb)
        log(f"Vídeo: {video} ({video.stat().st_size / 1e9:.2f} GB)")

        item = current(item_id) or item  # pega edições feitas enquanto baixava
        cover = prepare_cover(item, yt_thumb, dest, video)
        # Prefixo do jogo no formato chinês (【魔兽争霸3】...), mesmo em títulos aprovados antes da troca
        title = game_prefix.apply(item.get("title") or item.get("yt", {}).get("title") or "Sem título")[:TITLE_MAX]
        # A Bilibili não aceita envio sem nenhuma tag: se ficou vazio, usa uma tag padrão
        tags = clean_tags(item.get("tags")) or [os.environ.get("BILIBILI_DEFAULT_TAG", "").strip() or "YouTube"]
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
            desc=game_prefix.apply(item.get("desc") or "")[:DESC_MAX],  # mesmo prefixo do título
            dynamic=item.get("dynamic") or "",
            cover=cover,
            dtime=dtime,
            no_reprint=1 if item.get("no_reprint") else 0,
            up_close_reply=bool(item.get("close_reply")),
            up_close_danmu=bool(item.get("close_danmu")),
        )
        if item.get("tid_v2"):
            kwargs["tid_v2"] = int(item["tid_v2"])
        log(f"[upload] {title!r} tid={kwargs['tid']} dtime={dtime} copyright={copyright}")
        NEXT.start(item_id)  # enquanto este sobe, o próximo já baixa
        t0 = time.monotonic()
        upload_with_retries(item_id, kwargs, video.stat().st_size, cookie_file, title)
        took["upload"] = round(time.monotonic() - t0)

        # Só o envio que acabou de subir, e nunca o BV de outra partida com o mesmo título
        bvid = find_bvid(cookie_file, title, max_age_hours=6, exclude=used_bvids(item_id))
        update_item(
            item_id,
            status="done",
            step=None,
            error=None,
            uploaded_at=now_iso(),
            bvid=bvid,
            scheduled_dtime=dtime,
            force_reupload=False,
            stale_retries=None,
            resumed=None,
            cached_bytes=None,
            took=took,
        )
        log(f"[ok] {item_id} enviado" + (f" ({bvid})" if bvid else ""))
        ok = True
        # Outras plataformas marcadas para este vídeo (aproveita o arquivo já baixado)
        send_targets(current(item_id) or item, video)
    finally:
        PROGRESS.clear()
        # Com a pasta de cache, uma falha guarda o que já foi baixado para a próxima tentativa
        if ok or not VIDEO_CACHE:
            shutil.rmtree(dest, ignore_errors=True)
        elif dest.exists():
            log(f"[cache] guardando o download em {dest} para a próxima tentativa")
            try:
                update_item(item_id, cached_bytes=partial_bytes(dest) or None)
            except Exception:  # noqa: BLE001
                traceback.print_exc()


# ---------------------------------------------------------------- análise (审核) da Bilibili

# Códigos de estado dos vídeos no Creator Center da Bilibili -> (tipo, texto)
REVIEW_STATES = {
    0: ("live", "No ar"),
    1: ("live", "No ar"),
    -40: ("scheduled", "Aprovado, publicação agendada"),
    -2: ("rejected", "Recusado na análise"),
    -3: ("blocked", "Bloqueado"),
    -4: ("blocked", "Bloqueado"),
    -5: ("blocked", "Bloqueado pela moderação"),
    -11: ("failed", "Problema no arquivo de vídeo"),
    -12: ("failed", "Falha ao processar o vídeo"),
    -16: ("failed", "Falha ao converter o vídeo"),
    -14: ("removed", "Na lixeira"),
    -100: ("removed", "Excluído"),
}


def review_of(arc: dict, videos: list | None) -> dict:
    """Resumo da análise a partir de um item de arc_audits."""
    try:
        code = int(arc.get("state"))
    except (TypeError, ValueError):
        code = None
    kind, label = REVIEW_STATES.get(code, ("review", "Em análise")) if code is not None else ("review", "Em análise")
    reasons: list[str] = []
    for txt in [arc.get("reject_reason")] + [
        x for v in (videos or []) if isinstance(v, dict) for x in (v.get("reject_reason"), v.get("fail_desc"))
    ]:
        txt = str(txt or "").strip()
        if txt and txt not in reasons:
            reasons.append(txt)
    if not reasons and kind not in ("live", "review", "scheduled"):
        desc = str(arc.get("state_desc") or "").strip()
        if desc:
            reasons.append(desc)
    return {
        "kind": kind, "label": label, "code": code, "reason": " · ".join(reasons)[:600] or None,
        "state_desc": str(arc.get("state_desc") or "")[:120] or None, "aid": arc.get("aid"),
    }


def bili_archives(cookie_file: str, pages: int = 5, page_size: int = 20):
    """Envios da conta, do mais novo para o mais antigo: (Archive, Videos)."""
    import requests

    data = json.loads(Path(cookie_file).read_text("utf-8"))
    cookies = {c["name"]: c["value"] for c in data.get("cookie_info", {}).get("cookies", [])}
    for pn in range(1, pages + 1):
        r = requests.get(
            "https://member.bilibili.com/x/web/archives",
            params={"pn": pn, "ps": page_size},
            cookies=cookies,
            headers={"User-Agent": "Mozilla/5.0", "Referer": "https://member.bilibili.com/"},
            timeout=20,
        )
        body = r.json()
        if body.get("code") not in (0, None):
            raise RuntimeError(f"Bilibili respondeu {body.get('code')}: {body.get('message')}")
        audits = (body.get("data") or {}).get("arc_audits") or []
        for a in audits:
            yield a.get("Archive") or {}, a.get("Videos") or []
        if len(audits) < page_size:
            return


_BILI_INDEX: dict | None = None
_BILI_INDEX_ERROR: Exception | None = None


def norm_title(t: str) -> str:
    """Título para comparar: sem o prefixo do jogo (antigo ou 【】), espaços, pontuação e maiúsculas."""
    import game_prefix

    return game_prefix.match_key(t)


def bili_index(cookie_file: str | None = None) -> dict:
    """Vídeos que já estão na conta da Bilibili: {"ids": {youtube_id: bv}, "titles": {titulo: [(bv, duração, título)]}}.

    Lê a lista de envios uma vez por execução. Os IDs do YouTube vêm do campo "fonte" (repost) e da descrição.
    """
    global _BILI_INDEX, _BILI_INDEX_ERROR
    if _BILI_INDEX is not None:
        return _BILI_INDEX
    import re

    if _BILI_INDEX_ERROR is not None:
        raise _BILI_INDEX_ERROR  # já falhou nesta execução: não insiste
    ids, titles = {}, {}
    yt_re = re.compile(r"(?:youtu\.be/|youtube\.com/(?:watch\?(?:[^\s]*&)?v=|shorts/|live/|embed/))([\w-]{11})")
    try:
        for arc, _videos in bili_archives(cookie_file or bilibili_cookie_file(), pages=BILI_INDEX_PAGES):
            bv = arc.get("bvid") or ""
            for vid in yt_re.findall(f"{arc.get('source') or ''} {arc.get('desc') or ''}"):
                ids.setdefault(vid, bv)
            t = norm_title(arc.get("title") or "")
            if t:
                titles.setdefault(t, []).append((bv, arc.get("duration"), arc.get("title") or ""))
    except Exception as e:  # noqa: BLE001
        _BILI_INDEX_ERROR = e
        raise
    _BILI_INDEX = {"ids": ids, "titles": titles}
    log(f"[bilibili] {len(titles)} vídeo(s) na conta para conferir repetidos")
    return _BILI_INDEX


def bili_match(yt_id: str | None, title: str | None, duration: int | None = None) -> str | None:
    """BV de um vídeo da conta que corresponde a esse vídeo do YouTube (pelo ID ou pelo título).

    Com o mesmo título, a duração e o número da partida (J1, J2, J3) separam os vídeos da mesma série.
    """
    idx = bili_index()
    if yt_id and yt_id in idx["ids"]:
        return idx["ids"][yt_id] or "?"
    t = norm_title(title or "")
    for bv, dur, btitle in idx["titles"].get(t, []) if t else []:
        if not game_prefix.other_match(title or "", duration, btitle, dur):
            return bv or "?"
    return None


def check_reviews() -> None:
    """Consulta na Bilibili a análise dos vídeos enviados recentemente e grava no card."""
    items = [i for i in load_queue()["items"] if due.review_due(i)]
    if not items:
        return
    log(f"[análise] conferindo {len(items)} vídeo(s) na Bilibili")
    try:
        cookie_file = bilibili_cookie_file()
        found: dict[str, tuple[dict, list]] = {}
        want_bv = {i["bvid"]: i for i in items if i.get("bvid")}
        want_title = {game_prefix.apply(i.get("title") or "")[:TITLE_MAX]: i for i in items if not i.get("bvid")}
        for arc, videos in bili_archives(cookie_file):
            it = want_bv.get(arc.get("bvid"))
            if it is None and arc.get("title") in want_title:
                cand = want_title[arc["title"]]
                up = parse_dt(cand.get("uploaded_at"))
                ctime = int(arc.get("ctime") or 0)
                if not up or not ctime or ctime >= up.timestamp() - 86400:
                    it = cand
            if it is not None and it["id"] not in found:
                found[it["id"]] = (arc, videos)
            if len(found) == len(items):
                break
    except Exception as e:  # noqa: BLE001
        log(f"[análise] não consegui consultar a Bilibili: {e}")
        return
    for it in items:
        old = it.get("review") or {}
        if it["id"] not in found:
            # Ainda não aparece na lista (envio muito recente) ou foi apagado/renomeado na Bilibili
            up = parse_dt(it.get("uploaded_at"))
            lost = bool(up and datetime.now(timezone.utc) - up > timedelta(hours=24))
            update_item(it["id"], review={
                **old, "recheck": False, "checked_at": now_iso(),
                "kind": "unknown" if lost else (old.get("kind") or "review"),
                "label": "Não encontrado na Bilibili" if lost else (old.get("label") or "Em análise"),
                "reason": None if lost else old.get("reason"),
            })
            continue
        arc, videos = found[it["id"]]
        rev = review_of(arc, videos)
        rev.update(checked_at=now_iso(), recheck=False)
        if rev["kind"] != old.get("kind") or rev.get("reason") != old.get("reason"):
            rev["changed_at"] = now_iso()
            log(f"[análise] {it['id']}: {rev['label']}" + (f" ({rev['reason']})" if rev.get("reason") else ""))
        else:
            rev["changed_at"] = old.get("changed_at")
        fields = {"review": rev}
        if not it.get("bvid") and arc.get("bvid"):
            fields["bvid"] = arc["bvid"]
        update_item(it["id"], **fields)


# ---------------------------------------------------------------- catálogo antigo (playlist/canal)

def catalog_tabs(url: str) -> list[tuple[str, str]]:
    """Abas a listar: playlist como está; canal -> vídeos e lives (transmissões)."""
    import re

    u = url.strip()
    if "list=" in u or "/playlist" in u:
        return [("playlist", u)]
    m = re.match(r"(https?://(?:www\.|m\.)?youtube\.com/(?:@[^/?#]+|channel/[^/?#]+|c/[^/?#]+|user/[^/?#]+))(/[^?#]*)?", u)
    if m:
        base, tab = m.group(1), (m.group(2) or "").strip("/")
        if tab in ("videos", "streams"):
            return [(tab, f"{base}/{tab}")]
        return [("videos", f"{base}/videos"), ("streams", f"{base}/streams")]
    return [("playlist", u)]


def list_catalog(req: dict) -> dict:
    """Lista os vídeos de uma playlist ou canal sem baixar nada."""
    import yt_dlp

    from ytdl import run_with_fallbacks

    opts = ydl_base_opts()
    opts.update({"noplaylist": False, "extract_flat": "in_playlist", "playlistend": CATALOG_MAX, "quiet": True})
    groups, title, errors = [], "", []
    for tab, url in catalog_tabs(req["url"]):
        log(f"[catálogo] listando {url}")

        def extract(o: dict, url=url) -> dict:
            with yt_dlp.YoutubeDL(o) as ydl:
                return ydl.extract_info(url, download=False)

        try:
            info = run_with_fallbacks(opts, extract, log=log)
        except Exception as e:  # noqa: BLE001
            # Canal sem a aba de lives (ou de vídeos): segue com a outra
            errors.append(str(e))
            log(f"[catálogo] {tab}: {e}")
            continue
        entries = []
        for e in info.get("entries") or []:
            if not e or not e.get("id") or len(str(e["id"])) != 11:
                continue  # playlists dentro do canal etc.
            if e.get("live_status") in ("is_upcoming", "is_live"):
                continue
            t = (e.get("title") or "").strip()
            if t in ("[Private video]", "[Deleted video]"):
                continue
            entries.append({"id": e["id"], "t": t[:200], "d": int(e.get("duration") or 0) or None})
        if entries:
            groups.append({"tab": tab, "entries": entries})
        title = title or info.get("channel") or info.get("uploader") or info.get("title") or ""
    if not groups:
        raise RuntimeError(errors[0] if errors else "Nenhum vídeo encontrado nesse link.")
    return {"title": str(title)[:120], "groups": groups}


def process_catalog() -> None:
    from ytdl import YouTubeBlocked

    try:
        reqs = json.loads(CATALOG_PATH.read_text("utf-8")).get("requests") or []
    except (OSError, ValueError):
        return
    for req in [r for r in reqs if r.get("status") == "new"]:
        rid = req["id"]

        def setr(data, **fields):
            for r in data.setdefault("requests", []):
                if r.get("id") == rid:
                    r.update(fields)
                    return True
            return False  # o site apagou o pedido

        try:
            result = list_catalog(req)
            n = sum(len(g["entries"]) for g in result["groups"])
            # Marca os vídeos que já estão na conta da Bilibili: o site deixa esses de fora
            try:
                hits = 0
                for g in result["groups"]:
                    for e in g["entries"]:
                        bv = bili_match(e["id"], e.get("t"), e.get("d"))
                        if bv:
                            e["bili"] = bv
                            hits += 1
                result["bili_error"] = None
                log(f"[catálogo] {hits} de {n} já estão na Bilibili")
            except Exception as e:  # noqa: BLE001
                log(f"[catálogo] não consegui conferir a Bilibili: {e}")
                result["bili_error"] = str(e)[:300]
            update_json(CATALOG_REL, lambda d: setr(d, status="ready", error=None, listed_at=now_iso(), **result),
                        f"catálogo: {rid} -> {n} vídeos")
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            msg = str(e)[:1200]
            if isinstance(e, YouTubeBlocked):
                msg = "O YouTube bloqueou o servidor do GitHub agora. Clique em Listar de novo daqui a pouco.\n\n" + msg
            update_json(CATALOG_REL, lambda d: setr(d, status="error", error=msg, run_url=RUN_URL),
                        f"catálogo: {rid} -> erro")


# ---------------------------------------------------------------- outras plataformas

def targets_due(item: dict) -> list[str]:
    """Plataformas extras que esperam envio e cujo horário de publicação já chegou."""
    pending = [p for p, t in (item.get("targets") or {}).items() if (t or {}).get("status") == "pending"]
    if not pending:
        return []
    publish_at = parse_dt(item.get("publish_at"))
    if publish_at and publish_at > datetime.now(timezone.utc):
        return []  # publica junto com a Bilibili: o cron de hora em hora envia quando chegar a hora
    return pending


def set_target(item_id: str, platform: str, **fields) -> None:
    cur = current(item_id) or {}
    targets = dict(cur.get("targets") or {})
    targets[platform] = {**(targets.get(platform) or {}), **fields}
    update_item(item_id, targets=targets)


def send_targets(item: dict, video: Path) -> int:
    """Envia o vídeo já baixado para cada plataforma extra pendente. Retorna o nº de falhas."""
    import platforms

    failures = 0
    yt = item.get("yt") or {}
    title = (yt.get("title") or item.get("title") or "Vídeo")
    desc = yt.get("description") or item.get("desc") or title
    tags = [str(t) for t in (yt.get("tags") or item.get("tags") or [])][:10]
    for p in targets_due(item):
        name = platforms.NAMES.get(p, p)
        try:
            set_target(item["id"], p, status="uploading", step=None, error=None, run_url=RUN_URL)
            label = f"Enviando para o {name}"
            PROGRESS.publish({"id": item["id"], "phase": "upload", "label": label, "percent": 0}, force=True)
            t0 = time.monotonic()

            def prog(done: int, total: int, label=label) -> None:
                el = time.monotonic() - t0
                speed = done / el if el > 1 else None
                PROGRESS.publish({
                    "id": item["id"], "phase": "upload", "label": label,
                    "percent": round(min(99.0, 100.0 * done / total), 1) if total else None,
                    "done_bytes": done, "total_bytes": total or None, "speed": speed,
                    "eta": (total - done) / speed if speed and total else None,
                })

            log(f"[{p}] enviando {video.name}")
            res = platforms.upload_to(p, video, title, desc, tags, prog)
            set_target(item["id"], p, status="done", error=None, id=res.get("id"), url=res.get("url"),
                       uploaded_at=now_iso())
            log(f"[{p}] ok {res}")
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            set_target(item["id"], p, status="error", error=str(e)[:1500], run_url=RUN_URL)
    PROGRESS.clear()
    return failures


def extra_only(item: dict) -> int:
    """Vídeo já está na Bilibili e só falta mandar para outras plataformas: baixa e envia."""
    item_id = item["id"]
    dest = WORK / f"{item_id}-extra"
    dest.mkdir(parents=True, exist_ok=True)
    try:
        for p in targets_due(item):
            set_target(item_id, p, status="pending", step="baixando do YouTube", run_url=RUN_URL)
        video, _ = download(item, dest)
        return send_targets(current(item_id) or item, video)
    finally:
        PROGRESS.clear()
        shutil.rmtree(dest, ignore_errors=True)


# ---------------------------------------------------------------- main

STALE_RETRIES = 2  # quantas vezes um envio interrompido no download volta sozinho para a fila


def recover_stale() -> None:
    """Destrava vídeos que ficaram "Enviando" porque a execução anterior morreu no meio.

    Só uma execução do "Processar fila" roda por vez (concurrency), então um item "uploading"
    de outra execução quer dizer que ela foi cancelada ou passou do tempo limite. Se parou no
    download, volta para a fila e tenta de novo; se parou no envio para a Bilibili, vira erro
    (não reenvia sozinho para não arriscar vídeo duplicado).
    """
    for item in load_queue()["items"]:
        if item.get("status") != "uploading" or (RUN_URL and item.get("run_url") == RUN_URL):
            continue
        step = str(item.get("step") or "")
        n = int(item.get("stale_retries") or 0) + 1
        log(f"[fila] {item['id']} ficou preso em 'Enviando' ({step}) por uma execução que não terminou")
        if "baixando" in step or "download" in step:
            if n <= STALE_RETRIES:
                update_item(item["id"], expect=("uploading",), status="ready", error=None, stale_retries=n,
                            step=f"a execução anterior parou durante o download; tentando de novo ({n}/{STALE_RETRIES})")
                continue
        update_item(item["id"], expect=("uploading",), status="error", failed_status="ready", step=None,
                    stale_retries=None, run_url=item.get("run_url"),
                    error=(f"A execução anterior parou no meio ({step or 'enviando'}) e não terminou "
                           "(foi cancelada ou passou do tempo limite do GitHub). Veja o log e clique em "
                           "Tentar de novo. Se ela parou durante o envio para a Bilibili, confira antes "
                           "se o vídeo já não apareceu na sua conta."))



def main() -> int:
    WORK.mkdir(parents=True, exist_ok=True)
    if os.environ.get("NO_PUSH") != "1":
        git("config", "user.name", "github-actions[bot]")
        git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")

    from ytdl import YouTubeBlocked

    sync_queue()
    try:
        recover_stale()
    except Exception:  # noqa: BLE001
        traceback.print_exc()
    try:
        prune_video_cache()
    except Exception:  # noqa: BLE001
        traceback.print_exc()
    failures = 0
    yt_blocked = False  # depois de um bloqueio, não insiste com o YouTube nesta execução

    def handle_block(item: dict, status: str, err: Exception) -> None:
        """YouTube bloqueou o servidor: agenda nova tentativa (outra execução = outro IP)."""
        n = int((current(item["id"]) or item).get("yt_blocks") or 0) + 1
        import watchdog
        expired = (" Os cookies do YouTube venceram: renove o secret YOUTUBE_COOKIES (veja o README)."
                   if watchdog.cookies_expired.value else "")
        if n > YT_BLOCK_RETRIES:
            update_item(item["id"], status="error", failed_status=status, step=None, next_try_at=None,
                        yt_blocks=0, run_url=RUN_URL,
                        error=(f"O YouTube bloqueou os servidores do GitHub em {n - 1} execuções seguidas. "
                               "Tente de novo mais tarde ou rode no seu PC (runner self-hosted, veja o README)."
                               + expired + "\n\n"
                               + str(err))[:1500])
            return
        retry_at = datetime.now(timezone.utc) + YT_BLOCK_WAIT
        update_item(item["id"], status=status, error=None, yt_blocks=n, run_url=RUN_URL,
                    next_try_at=retry_at.replace(microsecond=0).isoformat(),
                    step=(f"O YouTube bloqueou o servidor do GitHub; vai tentar de novo sozinho em cerca de 1 hora "
                          f"(tentativa {n} de {YT_BLOCK_RETRIES}).{expired}"))

    def handle_rate_limit(item: dict, err: Exception) -> None:
        """Bilibili recusou por excesso de envios: volta para a fila e tenta de novo mais tarde."""
        n = int((current(item["id"]) or item).get("bili_rate_blocks") or 0) + 1
        if n > BILI_RATE_RETRIES:
            update_item(item["id"], status="error", failed_status="ready", step=None, next_try_at=None,
                        bili_rate_blocks=0, run_url=RUN_URL,
                        error=(f"A Bilibili recusou o envio por excesso de envios em {n - 1} tentativas seguidas "
                               "(limite de envios da conta). Nada foi publicado; tente de novo mais tarde.\n\n"
                               + str(err))[:1500])
            return
        retry_at = datetime.now(timezone.utc) + BILI_RATE_WAIT
        mins = int(BILI_RATE_WAIT.total_seconds() // 60)
        update_item(item["id"], status="ready", error=None, bili_rate_blocks=n, run_url=RUN_URL,
                    next_try_at=retry_at.replace(microsecond=0).isoformat(),
                    step=(f"A Bilibili pediu para esperar (muitos envios seguidos); nada foi publicado. "
                          f"Vai tentar de novo sozinho em cerca de {mins} min (tentativa {n} de {BILI_RATE_RETRIES})."))

    # 0) Listar playlists/canais pedidos no "Catálogo antigo"
    # Com o envio pausado (due.BILIBILI_PAUSED), pula 0, 1 e 2: a fila fica como está
    try:
        if not due.BILIBILI_PAUSED:
            process_catalog()
    except Exception:  # noqa: BLE001
        traceback.print_exc()

    # 1) Buscar informações dos links novos
    for item in [i for i in load_queue()["items"] if i.get("status") == "new" and not due.BILIBILI_PAUSED]:
        retry_at = parse_dt(item.get("next_try_at"))
        if yt_blocked or (retry_at and retry_at > datetime.now(timezone.utc)):
            continue
        try:
            fetch_info(item)
            if item.get("yt_blocks") or item.get("next_try_at"):
                update_item(item["id"], yt_blocks=0, next_try_at=None, step=None)
        except YouTubeBlocked as e:
            traceback.print_exc()
            yt_blocked = True
            handle_block(item, "new", e)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            update_item(item["id"], status="error", failed_status="new", error=str(e)[:1500], run_url=RUN_URL)

    # 2) Enviar os aprovados
    bili_limited = False  # depois de um 21566, não envia mais nada nesta execução
    while not due.BILIBILI_PAUSED and not yt_blocked and not bili_limited and datetime.now(timezone.utc) - START < TIME_BUDGET:
        sync_queue()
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
            if item.get("yt_blocks") or item.get("next_try_at") or item.get("bili_rate_blocks"):
                update_item(item["id"], yt_blocks=0, bili_rate_blocks=0, next_try_at=None, step=None)
        except YouTubeBlocked as e:
            traceback.print_exc()
            yt_blocked = True
            handle_block(item, "ready", e)
        except BiliRateLimited as e:
            traceback.print_exc()
            bili_limited = True
            handle_rate_limit(item, e)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            update_item(item["id"], status="error", failed_status="ready", step=None,
                        error=str(e)[:1500], run_url=RUN_URL)

    # 3) Vídeos já enviados à Bilibili que ainda faltam em outras plataformas
    for item in [i for i in load_queue()["items"] if i.get("status") == "done" and targets_due(i)]:
        if datetime.now(timezone.utc) - START >= TIME_BUDGET:
            break
        try:
            failures += extra_only(item)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            failures += 1
            for p in targets_due(current(item["id"]) or item):
                set_target(item["id"], p, status="error", error=str(e)[:1500], run_url=RUN_URL)

    # 4) Resultado da análise (审核) da Bilibili dos vídeos enviados recentemente
    try:
        sync_queue()
        check_reviews()
    except Exception:  # noqa: BLE001
        traceback.print_exc()

    return 1 if failures else 0


if __name__ == "__main__":
    if PREFETCHING:
        sys.exit(prefetch_main())
    try:
        sys.exit(main())
    finally:
        NEXT.stop()
