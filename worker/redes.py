"""Página Postar: um post para várias redes de uma vez.

Arquivo de controle: redes/posts.json (editado pelo site em docs/redes.html).

  items: [{
    id, text, texts: {rede: texto só dela}, created_at,
    media: null | {kind: video|image, status: new|ready|error|expired, name, src (link do corte pronto) ou
                   parts (blobs do GitHub com os pedaços do arquivo enviado), sha, file, ig_file, error},
    nets: {rede: {mode: auto|manual, status: new|sending|done|error|todo, url, error, at}},
  }]
  conexoes: {rede: {ok, name, error, at}}   o que o site usa para saber quais redes postam sozinhas

Postam sozinhas (com os secrets): X, Instagram, Threads e Bluesky. TikTok e Kwai são sempre "manual": o TikTok não
aprova apps de uso próprio (sem aprovação o post sai privado) e o Kwai não tem API aberta. O site abre o app com o
vídeo e o texto prontos.

O arquivo de cada post fica num ref próprio (refs/redes/<id>), fora das branches, para não pesar no clone, e é lido
pelo raw.githubusercontent.com: o Instagram e o Threads só aceitam mídia por link público, e o celular baixa dali
para compartilhar. Some depois de KEEP_DAYS dias.

Uso: python worker/redes.py             posta o que estiver esperando
     python worker/redes.py --testar    confere as conexões (e renova os tokens da Meta)
     python worker/redes.py --renovar   só renova os tokens da Meta (toda semana)
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import traceback
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

ROOT = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT / "redes/posts.json"
TOKENS_PATH = ROOT / "redes/tokens.json"
BRANCH = os.environ.get("BRANCH", "main")
REPO = os.environ.get("GITHUB_REPOSITORY", "forkxx/bilibili")
RUN_URL = os.environ.get("RUN_URL", "")
KEEP_DAYS = 14
RAW_MAX = 95_000_000  # o raw.githubusercontent.com e o git param em 100 MB

GRAPH_VERSION = os.environ.get("FACEBOOK_GRAPH_VERSION", "v26.0")
IG = f"https://graph.instagram.com/{GRAPH_VERSION}"
THREADS = "https://graph.threads.net/v1.0"
X_API = "https://api.x.com/2"

SECRETS = {
    "x": ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"],
    "instagram": ["INSTAGRAM_TOKEN"],
    "threads": ["THREADS_TOKEN"],
    "bluesky": ["BLUESKY_HANDLE", "BLUESKY_APP_PASSWORD"],
}
NAMES = {"x": "X", "instagram": "Instagram", "threads": "Threads", "bluesky": "Bluesky"}


def log(*a):
    print(*a, flush=True)


def now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def env(name: str) -> str:
    return os.environ.get(name, "").strip()


def configured(net: str) -> bool:
    return all(env(n) for n in SECRETS.get(net, ["-"]))


_hide: set[str] = set()


def scrub(text: str) -> str:
    """Tira senhas e tokens da mensagem: o erro vai para um arquivo público."""
    for v in {env(n) for ns in SECRETS.values() for n in ns if n != "BLUESKY_HANDLE"} | _hide:
        if v:
            text = text.replace(v, "***")
    return re.sub(r"((?:access_token|oauth_\w+)=)[^&\s\"')]+", r"\1***", text)


# ---------------------------------------------------------------- git / arquivo de controle

def git(*args: str, check: bool = True, **kw) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True, **kw)


def load_data() -> dict:
    data = json.loads(DATA_PATH.read_text("utf-8")) if DATA_PATH.exists() else {}
    data.setdefault("items", [])
    data.setdefault("conexoes", {})
    return data


def sync() -> dict:
    git("fetch", "--quiet", "--depth=1", "origin", BRANCH)
    git("reset", "--quiet", "--hard", "FETCH_HEAD")
    return load_data()


def commit(change, message: str) -> None:
    """Aplica change() sobre a versão mais nova e grava. Repete se outra gravação entrar no meio."""
    for attempt in range(8):
        sync()
        if change() is False:
            return
        git("add", "redes")
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return
        git("commit", "--quiet", "-m", f"redes: {message}")
        if git("push", "--quiet", "origin", f"HEAD:{BRANCH}", check=False).returncode == 0:
            return
        time.sleep(1 + attempt * 2)
    raise RuntimeError("Não consegui gravar redes/posts.json (muitas gravações ao mesmo tempo).")


def update(fn, message: str) -> None:
    def change():
        data = load_data()
        if fn(data) is False:
            return False
        DATA_PATH.parent.mkdir(exist_ok=True)
        DATA_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")
        return True
    commit(change, message)


def find(data: dict, pid: str) -> dict | None:
    return next((p for p in data["items"] if p.get("id") == pid), None)


def set_net(pid: str, net: str, **kw) -> bool:
    """Muda a situação de uma rede. Devolve False se o post foi apagado ou a rede não está mais no automático."""
    ok = {"v": False}

    def fn(data):
        ok["v"] = False
        n = ((find(data, pid) or {}).get("nets") or {}).get(net)
        if not n or n.get("mode") != "auto" or (kw.get("status") == "sending" and n.get("status") != "new"):
            return False
        n.update(kw, at=now().isoformat())
        ok["v"] = True
        return True
    update(fn, f"{pid} {net} -> {kw.get('status')}")
    return ok["v"]


# ---------------------------------------------------------------- mídia

def fail(r: requests.Response, what: str) -> RuntimeError:
    try:
        b = r.json()
        e = b.get("error")
        msg = (e.get("error_user_msg") or e.get("message")) if isinstance(e, dict) else None
        msg = msg or b.get("detail") or b.get("message") or e or r.text
    except Exception:  # noqa: BLE001
        msg = r.text
    return RuntimeError(f"{what}: HTTP {r.status_code} {str(msg)[:500]}")


def fetch_media(media: dict, dest: Path) -> None:
    with open(dest, "wb") as fh:
        if media.get("src"):
            if not re.match(rf"https://github\.com/{re.escape(REPO)}/releases/download/", media["src"], re.I):
                raise RuntimeError("O vídeo escolhido não é um arquivo da Vitrine.")
            urls, headers = [media["src"]], {}
        else:
            urls = [f"https://api.github.com/repos/{REPO}/git/blobs/{s}" for s in media.get("parts") or []
                    if re.fullmatch(r"[0-9a-f]{40}", s)]
            headers = {"Authorization": f"Bearer {env('GITHUB_TOKEN')}", "Accept": "application/vnd.github.raw+json"}
        if not urls:
            raise RuntimeError("O arquivo não chegou ao GitHub. Envie de novo.")
        for u in urls:
            r = requests.get(u, headers=headers, stream=True, timeout=300)
            if not r.ok:
                raise fail(r, "Não consegui ler o arquivo")
            for b in r.iter_content(1 << 20):
                fh.write(b)


def probe(path: Path) -> dict:
    out = subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(path)],
                         text=True, capture_output=True)
    try:
        d = json.loads(out.stdout or "{}")
    except ValueError:
        d = {}
    v = next((s for s in d.get("streams", []) if s.get("codec_type") == "video"), None)
    if not v:
        raise RuntimeError("O arquivo não parece ser um vídeo.")
    a = next((s for s in d["streams"] if s.get("codec_type") == "audio"), None)
    num, _, den = (v.get("avg_frame_rate") or "0/1").partition("/")
    return {"v": v.get("codec_name"), "pix": v.get("pix_fmt"), "a": a and a.get("codec_name"), "w": int(v["width"]), "h": int(v["height"]),
            "fps": float(num) / (float(den or 1) or 1), "dur": float(d["format"].get("duration") or 0), "size": path.stat().st_size,
            "fmt": d["format"].get("format_name", "")}


def prepare_video(src: Path, out: Path) -> dict:
    """MP4 H.264/AAC que as quatro redes aceitam. Se já estiver assim, só arruma o começo do arquivo (faststart)."""
    p = probe(src)
    fine = (p["v"] == "h264" and p["pix"] == "yuv420p" and p["a"] in (None, "aac") and "mp4" in p["fmt"]
            and max(p["w"], p["h"]) <= 1920 and 23 <= p["fps"] <= 60.5 and p["size"] <= RAW_MAX)
    cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a:0?", "-movflags", "+faststart"]
    if fine:
        cmd += ["-c", "copy"]
    else:
        rate = min(8000, int(RAW_MAX * 0.88 * 8 / 1000 / max(p["dur"], 1)) - 128)
        if rate < 700:
            raise RuntimeError("O vídeo é longo demais para mandar por aqui (até uns 14 minutos).")
        cmd += ["-vf", "scale='min(iw,if(gte(iw,ih),1920,1080))':'min(ih,if(gte(iw,ih),1080,1920))':force_original_aspect_ratio=decrease:"
                       "force_divisible_by=2,format=yuv420p",
                "-r", str(30 if p["fps"] < 23 else min(60, round(p["fps"], 3))),
                "-c:v", "libx264", "-preset", "veryfast", "-b:v", f"{rate}k", "-maxrate", f"{int(rate * 1.2)}k", "-bufsize", f"{rate * 2}k",
                "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2"]
    r = subprocess.run([*cmd, str(out)], text=True, capture_output=True)
    if r.returncode or not out.exists():
        raise RuntimeError(f"Não consegui preparar o vídeo: {r.stderr[-300:]}")
    p = probe(out)
    if p["size"] > 100_000_000:
        raise RuntimeError("O vídeo ficou grande demais (o limite é 100 MB).")
    return {"w": p["w"], "h": p["h"], "dur": round(p["dur"], 1), "size": p["size"]}


def prepare_image(src: Path, out: Path, ig: Path) -> dict:
    """JPEG para todas. O feed do Instagram só aceita de 4:5 a 1,91:1: fora disso, a imagem ganha bordas desfocadas."""
    from PIL import Image, ImageFilter, ImageOps

    im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")
    im.thumbnail((2160, 2160))
    im.save(out, quality=90)
    w, h = im.size
    info = {"w": w, "h": h, "size": out.stat().st_size}
    if not 0.8 <= w / h <= 1.91:
        W, H = (round(h * 0.8), h) if w / h < 0.8 else (w, round(w / 1.9))
        bg = ImageOps.fit(im, (max(1, W // 8), max(1, H // 8))).filter(ImageFilter.GaussianBlur(6)).resize((W, H))
        bg.paste(im, ((W - w) // 2, (H - h) // 2))
        bg.save(ig, quality=90)
        info["ig_file"] = ig.name
    return info


def publish_files(pid: str, files: list[Path]) -> str:
    """Guarda os arquivos num commit solto em refs/redes/<id> e devolve o sha."""
    tree = "".join(f"100644 blob {git('hash-object', '-w', str(f)).stdout.strip()}\t{f.name}\n" for f in files)
    t = git("mktree", input=tree).stdout.strip()
    sha = git("commit-tree", t, "-m", f"redes: arquivos de {pid}").stdout.strip()
    r = git("push", "--quiet", "--force", "origin", f"{sha}:refs/redes/{pid}", check=False)
    if r.returncode:
        raise RuntimeError(f"Não consegui guardar o arquivo no GitHub: {r.stderr[-300:]}")
    return sha


def raw_url(media: dict, name: str | None = None) -> str:
    return f"https://raw.githubusercontent.com/{REPO}/{media['sha']}/{name or media['file']}"


def do_media(post: dict, work: Path) -> None:
    pid, media = post["id"], post["media"]
    log(f"[{pid}] preparando o arquivo")
    try:
        src = work / f"{pid}-origem"
        fetch_media(media, src)
        d = work / pid
        d.mkdir(exist_ok=True)
        if media.get("kind") == "video":
            out = d / "video.mp4"
            info, files = prepare_video(src, out), [out]
        else:
            out, ig = d / "imagem.jpg", d / "instagram.jpg"
            info = prepare_image(src, out, ig)
            files = [out] + ([ig] if info.get("ig_file") else [])
        src.unlink()
        new = {**info, "sha": publish_files(pid, files), "file": out.name, "status": "ready", "error": None}
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        new = {"status": "error", "error": scrub(str(e))[:700]}

    def fn(data):
        p = find(data, pid)
        if not p or not p.get("media"):
            return False
        p["media"].update(new)
        if new["status"] == "ready":
            p["media"].pop("parts", None)
        else:
            for n in p["nets"].values():
                if n["mode"] == "auto" and n["status"] == "new":
                    n.update(status="error", error=f"O arquivo não ficou pronto: {new['error']}", at=now().isoformat())
        return True
    update(fn, f"{pid} arquivo {'pronto' if new['status'] == 'ready' else 'com erro'}")


def local_file(post: dict, work: Path) -> Path:
    """O arquivo pronto, nesta máquina (baixa de novo se foi outra execução que preparou)."""
    m = post["media"]
    f = work / post["id"] / m["file"]
    if not f.exists():
        f.parent.mkdir(exist_ok=True)
        r = requests.get(raw_url(m), timeout=300)
        if not r.ok:
            raise fail(r, "Não consegui ler o arquivo do post")
        f.write_bytes(r.content)
    return f


def cleanup(data: dict) -> None:
    """Apaga os arquivos dos posts removidos ou com mais de KEEP_DAYS dias."""
    refs = [ln.split("\t")[1] for ln in git("ls-remote", "origin", "refs/redes/*", check=False).stdout.splitlines()]
    limit = (now() - timedelta(days=KEEP_DAYS)).isoformat()
    keep = {p["id"] for p in data["items"] if p.get("created_at", "")[:19] > limit[:19]}
    old = [r for r in refs if r.rsplit("/", 1)[1] not in keep]
    if not old:
        return
    git("push", "--quiet", "origin", *[f":{r}" for r in old], check=False)
    gone = {r.rsplit("/", 1)[1] for r in old}

    def fn(d):
        hit = [p for p in d["items"] if p["id"] in gone and (p.get("media") or {}).get("status") == "ready"]
        for p in hit:
            p["media"]["status"] = "expired"
        return bool(hit)
    update(fn, "arquivos antigos apagados")


# ---------------------------------------------------------------- tokens da Meta (60 dias, renovados aqui)
# O workflow não pode mudar secrets, então o token renovado fica em redes/tokens.json, cifrado com uma chave tirada
# do próprio secret. Trocar o secret invalida o que estava guardado.

def _fernet(secret: str):
    from cryptography.fernet import Fernet
    return Fernet(base64.urlsafe_b64encode(hashlib.sha256(b"vitrine-redes:" + secret.encode()).digest()))


def _tokens() -> dict:
    return json.loads(TOKENS_PATH.read_text("utf-8")) if TOKENS_PATH.exists() else {}


def meta_token(net: str) -> str:
    secret = env(SECRETS[net][0])
    kept = _tokens().get(net)
    if kept:
        try:
            tok = _fernet(secret).decrypt(kept["v"].encode()).decode()
            _hide.add(tok)
            return tok
        except Exception:  # noqa: BLE001  (o secret foi trocado: vale o novo)
            pass
    return secret


def renew(net: str) -> None:
    url, grant = {"instagram": ("https://graph.instagram.com/refresh_access_token", "ig_refresh_token"),
                  "threads": ("https://graph.threads.net/refresh_access_token", "th_refresh_token")}[net]
    try:
        r = requests.get(url, params={"grant_type": grant, "access_token": meta_token(net)}, timeout=30)
    except requests.RequestException as e:
        log(f"[{net}] sem resposta ao renovar o token ({type(e).__name__})")
        return
    if not r.ok:  # token com menos de 24 h não pode ser renovado: tenta na semana que vem
        log(f"[{net}] token não renovado: {scrub(str(fail(r, 'Meta')))}")
        return
    tok = r.json()["access_token"]
    print(f"::add-mask::{tok}", flush=True)
    _hide.add(tok)
    enc = _fernet(env(SECRETS[net][0])).encrypt(tok.encode()).decode()

    def change():
        d = _tokens()
        d[net] = {"v": enc, "at": now().isoformat()}
        TOKENS_PATH.parent.mkdir(exist_ok=True)
        TOKENS_PATH.write_text(json.dumps(d, indent=2) + "\n", "utf-8")
        return True
    commit(change, f"token do {NAMES[net]} renovado")
    log(f"[{net}] token renovado")


# ---------------------------------------------------------------- X

def x_session():
    from requests_oauthlib import OAuth1Session
    return OAuth1Session(*[env(n) for n in SECRETS["x"]])


def x_name() -> str:
    r = x_session().get(f"{X_API}/users/me", timeout=30)
    if not r.ok:
        raise fail(r, "O X recusou as chaves")
    return "@" + r.json()["data"]["username"]


def post_x(post: dict, text: str, work: Path) -> str:
    s, body = x_session(), {"text": text}
    if post.get("media"):
        f, video = local_file(post, work), post["media"]["kind"] == "video"
        r = s.post(f"{X_API}/media/upload/initialize", json={
            "media_type": "video/mp4" if video else "image/jpeg", "total_bytes": f.stat().st_size,
            "media_category": "tweet_video" if video else "tweet_image"}, timeout=60)
        if not r.ok:
            raise fail(r, "X: não consegui abrir o envio do arquivo")
        mid = str(r.json()["data"]["id"])
        with open(f, "rb") as fh:
            for i, chunk in enumerate(iter(lambda: fh.read(4 * 1024 * 1024), b"")):
                r = s.post(f"{X_API}/media/upload/{mid}/append", data={"segment_index": str(i)},
                           files={"media": ("parte", chunk, "application/octet-stream")}, timeout=300)
                if not r.ok:
                    raise fail(r, "X: o envio do arquivo falhou")
        r = s.post(f"{X_API}/media/upload/{mid}/finalize", timeout=120)
        if not r.ok:
            raise fail(r, "X: o arquivo não foi aceito")
        info, end = r.json()["data"].get("processing_info"), time.time() + 900
        while info and info.get("state") not in ("succeeded", None):
            if info["state"] == "failed":
                raise RuntimeError(f"X: o vídeo não foi aceito ({(info.get('error') or {}).get('message', 'sem detalhes')})")
            if time.time() > end:
                raise RuntimeError("X: o vídeo demorou demais para processar.")
            time.sleep(min(30, info.get("check_after_secs") or 5))
            r = s.get(f"{X_API}/media/upload", params={"command": "STATUS", "media_id": mid}, timeout=60)
            if not r.ok:
                raise fail(r, "X: não consegui acompanhar o vídeo")
            info = r.json()["data"].get("processing_info")
        body["media"] = {"media_ids": [mid]}
    r = s.post(f"{X_API}/tweets", json=body, timeout=60)
    if not r.ok:
        raise fail(r, "X: o post não foi aceito")
    return f"https://x.com/i/status/{r.json()['data']['id']}"


# ---------------------------------------------------------------- Instagram e Threads

def meta(method: str, net: str, path: str, what: str, **params) -> dict:
    base = IG if net == "instagram" else THREADS
    kw = {"params": params} if method == "GET" else {"data": params}
    r = requests.request(method, f"{base}/{path}", headers={"Authorization": f"Bearer {meta_token(net)}"}, timeout=90, **kw)
    if not r.ok:
        raise fail(r, f"{NAMES[net]}: {what}")
    return r.json()


def meta_wait(net: str, cid: str) -> None:
    """Espera a Meta baixar e processar a mídia."""
    field = "status_code" if net == "instagram" else "status"
    fields = "status_code,status" if net == "instagram" else "status,error_message"
    end = time.time() + 900
    while True:
        d = meta("GET", net, cid, "não consegui acompanhar o envio", fields=fields)
        st = d.get(field)
        if st == "FINISHED":
            return
        if st in ("ERROR", "EXPIRED"):
            raise RuntimeError(f"{NAMES[net]}: a mídia não foi aceita ({d.get('error_message') or d.get('status') or st})")
        if time.time() > end:
            raise RuntimeError(f"{NAMES[net]}: a mídia demorou demais para processar.")
        time.sleep(6)


def instagram_me() -> dict:
    return meta("GET", "instagram", "me", "o token não foi aceito", fields="user_id,username")


def post_instagram(post: dict, text: str, work: Path) -> str:
    m = post.get("media")
    if not m:
        raise RuntimeError("O Instagram só aceita post com foto ou vídeo.")
    uid = instagram_me()["user_id"]
    args = ({"media_type": "REELS", "video_url": raw_url(m)} if m["kind"] == "video"
            else {"image_url": raw_url(m, m.get("ig_file"))})
    cid = meta("POST", "instagram", f"{uid}/media", "o post não foi aceito", caption=text, **args)["id"]
    meta_wait("instagram", cid)
    pid = meta("POST", "instagram", f"{uid}/media_publish", "não consegui publicar", creation_id=cid)["id"]
    return permalink("instagram", pid) or "https://www.instagram.com/"


def threads_me() -> dict:
    return meta("GET", "threads", "me", "o token não foi aceito", fields="id,username")


def post_threads(post: dict, text: str, work: Path) -> str:
    m = post.get("media")
    args = {"media_type": "TEXT"} if not m else (
        {"media_type": "VIDEO", "video_url": raw_url(m)} if m["kind"] == "video" else {"media_type": "IMAGE", "image_url": raw_url(m)})
    if text:
        args["text"] = text
    cid = meta("POST", "threads", "me/threads", "o post não foi aceito", **args)["id"]
    meta_wait("threads", cid)
    pid = meta("POST", "threads", "me/threads_publish", "não consegui publicar", creation_id=cid)["id"]
    return permalink("threads", pid) or "https://www.threads.com/"


def permalink(net: str, pid: str) -> str:
    try:  # o post já saiu: não achar o link não é erro
        return meta("GET", net, pid, "sem link", fields="permalink").get("permalink", "")
    except Exception:  # noqa: BLE001
        return ""


# ---------------------------------------------------------------- Bluesky

class Bsky:
    def __init__(self):
        r = requests.post("https://bsky.social/xrpc/com.atproto.server.createSession", timeout=30, json={
            "identifier": env("BLUESKY_HANDLE").lstrip("@"), "password": env("BLUESKY_APP_PASSWORD")})
        if not r.ok:
            raise fail(r, "O Bluesky recusou o login")
        d = r.json()
        self.did, self.handle = d["did"], d["handle"]
        self.auth = {"Authorization": f"Bearer {d['accessJwt']}"}
        _hide.add(d["accessJwt"])
        svc = [s for s in (d.get("didDoc") or {}).get("service", []) if s.get("type") == "AtprotoPersonalDataServer"]
        self.pds = svc[0]["serviceEndpoint"].rstrip("/") if svc else "https://bsky.social"

    def call(self, method: str, name: str, what: str, **kw) -> dict:
        r = requests.request(method, f"{self.pds}/xrpc/{name}", timeout=120, **{"headers": self.auth, **kw})
        if not r.ok:
            raise fail(r, f"Bluesky: {what}")
        return r.json()

    def image(self, path: Path) -> dict:
        from io import BytesIO
        from PIL import Image

        im, data = Image.open(path).convert("RGB"), path.read_bytes()
        edge, q = 2000, 88
        while len(data) > 950_000:
            c = im.copy()
            c.thumbnail((edge, edge))
            buf = BytesIO()
            c.save(buf, "JPEG", quality=q)
            data, edge, q = buf.getvalue(), int(edge * 0.88), max(70, q - 4)
        return self.call("POST", "com.atproto.repo.uploadBlob", "o envio da imagem falhou", data=data,
                         headers={**self.auth, "Content-Type": "image/jpeg"})["blob"]

    def video(self, path: Path) -> dict:
        host = re.sub(r"^https?://", "", self.pds)
        tok = self.call("GET", "com.atproto.server.getServiceAuth", "não liberou o envio de vídeo", params={
            "aud": f"did:web:{host}", "lxm": "com.atproto.repo.uploadBlob", "exp": int(time.time()) + 1500})["token"]
        _hide.add(tok)
        api = "https://video.bsky.app/xrpc"
        with open(path, "rb") as fh:
            r = requests.post(f"{api}/app.bsky.video.uploadVideo", params={"did": self.did, "name": f"{int(time.time())}.mp4"}, data=fh,
                              headers={"Authorization": f"Bearer {tok}", "Content-Type": "video/mp4"}, timeout=(30, 1200))
        d = r.json() if "json" in r.headers.get("content-type", "") else {}
        job = d.get("jobStatus") or d
        if not job.get("jobId"):  # 409 "already_exists" também traz o jobId do mesmo vídeo
            raise fail(r, "Bluesky: o envio do vídeo falhou")
        end = time.time() + 900
        while not job.get("blob"):
            if job.get("state") == "JOB_STATE_FAILED":
                raise RuntimeError(f"Bluesky: o vídeo não foi aceito ({job.get('message') or job.get('error') or 'sem detalhes'})")
            if time.time() > end:
                raise RuntimeError("Bluesky: o vídeo demorou demais para processar.")
            time.sleep(4)
            r = requests.get(f"{api}/app.bsky.video.getJobStatus", params={"jobId": job["jobId"]}, timeout=30)
            if not r.ok:
                raise fail(r, "Bluesky: não consegui acompanhar o vídeo")
            job = r.json()["jobStatus"]
        return job["blob"]

    def facets(self, text: str) -> list[dict]:
        """Links, #hashtags e @menções só viram clicáveis se o post disser onde estão (em bytes)."""
        out = []

        def add(a, b, feature):
            out.append({"index": {"byteStart": len(text[:a].encode()), "byteEnd": len(text[:b].encode())},
                        "features": [feature]})
        for m in re.finditer(r"https?://[^\s<>\"]+", text):
            url = m.group().rstrip(".,;:!?)")
            add(m.start(), m.start() + len(url), {"$type": "app.bsky.richtext.facet#link", "uri": url})
        for m in re.finditer(r"(?<!\S)#([^\s#.,;:!?()\"']{1,64})", text):
            if not m.group(1).isdigit():
                add(m.start(), m.end(), {"$type": "app.bsky.richtext.facet#tag", "tag": m.group(1)})
        for m in re.finditer(r"(?<![\w/@.])@((?:[a-z0-9-]+\.)+[a-z]{2,})", text, re.I):
            r = requests.get(f"{self.pds}/xrpc/com.atproto.identity.resolveHandle", params={"handle": m.group(1)}, timeout=15)
            if r.ok:
                add(m.start(), m.end(), {"$type": "app.bsky.richtext.facet#mention", "did": r.json()["did"]})
        return out

    def card(self, text: str, work: Path) -> dict | None:
        """Post só com link do YouTube: monta o cartão com a thumb (o Bluesky não monta sozinho)."""
        m = re.search(r"https?://(?:www\.|m\.)?(?:youtube\.com|youtu\.be)/\S+", text)
        if not m:
            return None
        try:
            d = requests.get("https://www.youtube.com/oembed", params={"url": m.group(), "format": "json"}, timeout=15).json()
            thumb = work / "cartao.jpg"
            thumb.write_bytes(requests.get(d["thumbnail_url"], timeout=15).content)
            return {"$type": "app.bsky.embed.external", "external": {
                "uri": m.group(), "title": d["title"], "description": d.get("author_name", ""), "thumb": self.image(thumb)}}
        except Exception as e:  # noqa: BLE001  (sem cartão o post sai do mesmo jeito)
            log(f"[bluesky] sem cartão do link ({type(e).__name__})")
            return None


def post_bluesky(post: dict, text: str, work: Path) -> str:
    b, m = Bsky(), post.get("media")
    rec = {"$type": "app.bsky.feed.post", "text": text, "langs": ["pt-BR"],
           "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"), "facets": b.facets(text)}
    if m:
        f, ratio = local_file(post, work), {"width": m["w"], "height": m["h"]}
        rec["embed"] = ({"$type": "app.bsky.embed.video", "video": b.video(f), "aspectRatio": ratio} if m["kind"] == "video"
                        else {"$type": "app.bsky.embed.images", "images": [{"alt": "", "image": b.image(f), "aspectRatio": ratio}]})
    else:
        card = b.card(text, work)
        if card:
            rec["embed"] = card
    d = b.call("POST", "com.atproto.repo.createRecord", "o post não foi aceito",
               json={"repo": b.did, "collection": "app.bsky.feed.post", "record": rec})
    return f"https://bsky.app/profile/{b.handle}/post/{d['uri'].rsplit('/', 1)[1]}"


POST = {"x": post_x, "instagram": post_instagram, "threads": post_threads, "bluesky": post_bluesky}
WHO = {"x": x_name, "instagram": lambda: "@" + instagram_me()["username"],
       "threads": lambda: "@" + threads_me()["username"], "bluesky": lambda: "@" + Bsky().handle}


# ---------------------------------------------------------------- execução

def todo(post: dict) -> list[str]:
    return [n for n, s in (post.get("nets") or {}).items() if s.get("mode") == "auto" and s.get("status") == "new" and n in POST]


def media_state(post: dict) -> str:
    return (post.get("media") or {}).get("status") or "none"


def do_net(post: dict, net: str, work: Path) -> None:
    pid = post["id"]
    if not configured(net):
        set_net(pid, net, status="error", error=f"Faltam os secrets do {NAMES[net]}: {', '.join(SECRETS[net])}.")
        return
    if not set_net(pid, net, status="sending", error=None, run_url=RUN_URL):
        return
    log(f"[{pid}] postando no {NAMES[net]}")
    try:
        url = POST[net](post, (post.get("texts") or {}).get(net) or post.get("text") or "", work)
        set_net(pid, net, status="done", url=url, error=None)
        log(f"[{pid}] {NAMES[net]}: {url}")
    except Exception as e:  # noqa: BLE001
        msg = scrub(str(e))[:700]
        if isinstance(e, requests.RequestException):
            msg = f"A conexão com o {NAMES[net]} caiu. Confira se o post saiu antes de tentar de novo. ({type(e).__name__})"
        log(f"[{pid}] {NAMES[net]} falhou: {msg}")
        set_net(pid, net, status="error", error=msg)


def unstick(data: dict) -> bool:
    """Só roda uma execução por vez: "sending" no começo é sobra de uma que morreu no meio."""
    hit = False
    for p in data["items"]:
        for n in (p.get("nets") or {}).values():
            if n.get("status") == "sending":
                n.update(status="error", error="O envio parou no meio. Confira na rede se o post saiu antes de tentar de novo.")
                hit = True
    return hit


def run_posts() -> None:
    update(unstick, "envio interrompido")
    with tempfile.TemporaryDirectory() as t:
        work, seen = Path(t), set()
        while True:
            jobs = []
            for p in sync()["items"]:
                st = media_state(p)
                if st == "new":
                    jobs.append((p, None))
                elif st in ("none", "ready"):
                    jobs += [(p, n) for n in todo(p)]
            # `seen`: uma gravação que não pegou não pode virar laço infinito nem post repetido
            job = next(((p, n) for p, n in jobs if (p["id"], n, p["nets"].get(n, {}).get("try")) not in seen), None)
            if not job:
                break
            p, n = job
            seen.add((p["id"], n, p["nets"].get(n, {}).get("try")))
            if n is None:
                do_media(p, work)
            else:
                do_net(p, n, work)
    cleanup(sync())


def test_storage(work: Path) -> None:
    """Confere o caminho do arquivo: guardar em refs/redes e ler pelo link público (a limpeza apaga depois)."""
    f = work / "teste.txt"
    f.write_text(now().isoformat())
    url = raw_url({"sha": publish_files("teste", [f]), "file": f.name})
    r = requests.get(url, timeout=30)
    if not r.ok or r.text != f.read_text():
        raise fail(r, "O arquivo de teste não abriu pelo link público")
    log("[arquivos] guardar e ler pelo link público: ok")


def test_connections() -> None:
    with tempfile.TemporaryDirectory() as t:
        test_storage(Path(t))
    res = {}
    for net in WHO:
        if not configured(net):
            miss = [s for s in SECRETS[net] if not env(s)]
            res[net] = {"ok": False, "error": f"Falta o secret {', '.join(miss)}." if len(miss) < len(SECRETS[net]) else None}
            continue
        try:
            res[net] = {"ok": True, "name": WHO[net]()}
        except Exception as e:  # noqa: BLE001
            res[net] = {"ok": False, "error": scrub(str(e))[:500]}
        log(f"[{net}] {res[net]}")

    def fn(data):
        data["conexoes"] = {n: {**r, "at": now().isoformat()} for n, r in res.items()}
        data["testado"] = now().isoformat()
        return True
    update(fn, "conexões conferidas")


def main() -> None:
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898283+github-actions[bot]@users.noreply.github.com")
    if "--testar" in sys.argv or "--renovar" in sys.argv:
        sync()
        for net in ("instagram", "threads"):
            if configured(net):
                renew(net)
        if "--testar" in sys.argv:
            test_connections()
    run_posts()


if __name__ == "__main__":
    main()
