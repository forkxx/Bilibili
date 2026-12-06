"""Envio para outras plataformas além da Bilibili, e leitura de estatísticas.

Usado por run.py (vídeo completo), shorts.py (Reels dos cortes) e stats.py (painel de desempenho).

Dailymotion (API v2, chave privada):
  DAILYMOTION_API_KEY, DAILYMOTION_API_SECRET   -> secrets
  DAILYMOTION_PROFILE_ID                        -> opcional; se faltar, usa o primeiro perfil de /v2/me

Facebook (Graph API, Página):
  FACEBOOK_PAGE_ID, FACEBOOK_PAGE_TOKEN, FACEBOOK_APP_ID -> secrets
  FACEBOOK_USER_TOKEN -> opcional; usado só para abrir a sessão de upload se o token da Página for recusado
"""

from __future__ import annotations

import os
import time
from pathlib import Path
from typing import Callable

GRAPH_VERSION = os.environ.get("FACEBOOK_GRAPH_VERSION", "v26.0")
GRAPH = f"https://graph.facebook.com/{GRAPH_VERSION}"
GRAPH_VIDEO = f"https://graph-video.facebook.com/{GRAPH_VERSION}"
DM_API = "https://api.dailymotion.com"

NAMES = {"dailymotion": "Dailymotion", "facebook": "Facebook"}

ProgressFn = Callable[[int, int], None]  # (bytes enviados, total)


def env(name: str) -> str:
    return os.environ.get(name, "").strip()


def configured(platform: str) -> bool:
    if platform == "dailymotion":
        return bool(env("DAILYMOTION_API_KEY") and env("DAILYMOTION_API_SECRET"))
    if platform == "facebook":
        return bool(env("FACEBOOK_PAGE_ID") and env("FACEBOOK_PAGE_TOKEN") and env("FACEBOOK_APP_ID"))
    return False


def missing_help(platform: str) -> str:
    if platform == "dailymotion":
        return "Dailymotion não configurado: crie os secrets DAILYMOTION_API_KEY e DAILYMOTION_API_SECRET (veja o README)."
    if platform == "facebook":
        return ("Facebook não configurado: crie os secrets FACEBOOK_APP_ID, FACEBOOK_PAGE_ID e "
                "FACEBOOK_PAGE_TOKEN (veja o README).")
    return f"Plataforma desconhecida: {platform}"


class Reader:
    """Arquivo que avisa quantos bytes já foram lidos (para a barra de progresso).

    Implementa __len__ para o requests mandar Content-Length e enviar em streaming,
    sem carregar o vídeo inteiro na memória.
    """

    def __init__(self, path: Path, on_progress: ProgressFn | None = None, offset: int = 0):
        self.fh = open(path, "rb")
        self.size = Path(path).stat().st_size
        self.fh.seek(offset)
        self.offset = offset
        self.read_bytes = offset
        self.on_progress = on_progress

    def __len__(self) -> int:
        return self.size - self.offset

    def read(self, n: int = -1) -> bytes:
        chunk = self.fh.read(n if n and n > 0 else 1024 * 1024)
        self.read_bytes += len(chunk)
        if self.on_progress:
            self.on_progress(self.read_bytes, self.size)
        return chunk

    def close(self) -> None:
        self.fh.close()


def _err(r, what: str) -> RuntimeError:
    try:
        body = r.json()
        msg = (body.get("error") or {}).get("message") if isinstance(body.get("error"), dict) else None
        msg = msg or body.get("error_description") or body.get("message") or body.get("error") or r.text
    except Exception:  # noqa: BLE001
        msg = r.text
    return RuntimeError(f"{what}: HTTP {r.status_code} {str(msg)[:600]}")


# ---------------------------------------------------------------- Dailymotion

def dailymotion_token(scope: str = "video.manage account.read") -> str:
    import requests

    r = requests.post(
        "https://oauth2.dailymotion.com/v2/token",
        data={"grant_type": "client_credentials", "client_id": env("DAILYMOTION_API_KEY"),
              "client_secret": env("DAILYMOTION_API_SECRET"), "scope": scope},
        timeout=30,
    )
    if not r.ok:
        raise _err(r, "Dailymotion recusou a chave da API")
    return r.json()["access_token"]


def dailymotion_profile(token: str) -> str:
    import requests

    pid = env("DAILYMOTION_PROFILE_ID")
    if pid:
        return pid
    r = requests.get(f"{DM_API}/v2/me", headers={"Authorization": f"Bearer {token}"}, timeout=30)
    if not r.ok:
        raise _err(r, "Não consegui ler o perfil do Dailymotion")
    profiles = r.json().get("profiles") or []
    if not profiles:
        raise RuntimeError("A chave do Dailymotion não tem nenhum canal. Marque o canal ao criar a chave.")
    return str(profiles[0].get("profile_id") or profiles[0].get("id"))


def dailymotion_upload(path: Path, title: str, description: str, tags: list[str],
                       on_progress: ProgressFn | None = None) -> dict:
    import requests
    from requests_toolbelt import MultipartEncoder, MultipartEncoderMonitor

    token = dailymotion_token()
    profile = dailymotion_profile(token)
    auth = {"Authorization": f"Bearer {token}"}
    r = requests.post(f"{DM_API}/v2/files/upload_sessions", headers=auth, timeout=30)
    if not r.ok:
        raise _err(r, "Dailymotion: não consegui abrir o upload")
    upload_url = r.json()["upload_url"]

    size = path.stat().st_size
    with open(path, "rb") as fh:
        enc = MultipartEncoder(fields={"file": (path.name, fh, "application/octet-stream")})
        mon = MultipartEncoderMonitor(enc, (lambda m: on_progress(min(m.bytes_read, size), size)) if on_progress else None)
        r = requests.post(upload_url, data=mon, headers={"Content-Type": mon.content_type}, timeout=(30, 3600))
    if not r.ok:
        raise _err(r, "Dailymotion: o envio do arquivo falhou")
    file_url = r.json().get("url")
    if not file_url:
        raise RuntimeError(f"Dailymotion não devolveu a URL do arquivo: {r.text[:300]}")

    # O token dura 30 min; o upload pode ter demorado mais
    auth = {"Authorization": f"Bearer {dailymotion_token()}"}
    body = {"title": title[:255] or "Vídeo", "visibility": "public", "is_for_kids": False,
            "source": {"file_url": file_url}}
    extra = {"description": description[:3000]} if description else {}
    if tags:
        extra["tags"] = tags[:10]
    r = requests.post(f"{DM_API}/v2/profiles/{profile}/videos", json={**body, **extra}, headers=auth, timeout=60)
    if r.status_code == 400 and extra:
        # Campo opcional recusado: tenta só com os obrigatórios
        r = requests.post(f"{DM_API}/v2/profiles/{profile}/videos", json=body, headers=auth, timeout=60)
    if not r.ok:
        raise _err(r, "Dailymotion: não consegui criar o vídeo")
    data = r.json()
    vid = str(data.get("id") or data.get("xid") or (data.get("video") or {}).get("id") or "")
    return {"id": vid, "url": f"https://www.dailymotion.com/video/{vid}" if vid else "https://www.dailymotion.com/"}


def dailymotion_stats(video_id: str) -> dict | None:
    import requests

    r = requests.get(f"{DM_API}/video/{video_id}", params={"fields": "views_total,likes_total"}, timeout=30)
    if not r.ok:
        return None
    d = r.json()
    return {"views": d.get("views_total"), "likes": d.get("likes_total")}


# ---------------------------------------------------------------- Facebook

def _fb_session_upload(path: Path, file_type: str, on_progress: ProgressFn | None) -> str:
    """Envia o arquivo pela Resumable Upload API e devolve o handle do arquivo."""
    import requests

    size = path.stat().st_size
    tokens = [t for t in (env("FACEBOOK_PAGE_TOKEN"), env("FACEBOOK_USER_TOKEN")) if t]
    last = None
    for token in tokens:
        r = requests.post(f"{GRAPH}/{env('FACEBOOK_APP_ID')}/uploads",
                          params={"file_name": path.name, "file_length": size, "file_type": file_type,
                                  "access_token": token}, timeout=30)
        if r.ok:
            break
        last = r
    else:
        raise _err(last, "Facebook: não consegui abrir o upload")
    session = r.json()["id"]  # "upload:<id>"
    offset = 0
    for attempt in range(6):
        rd = Reader(path, on_progress, offset)
        try:
            r = requests.post(f"{GRAPH}/{session}", data=rd,
                              headers={"Authorization": f"OAuth {token}", "file_offset": str(offset)},
                              timeout=(30, 3600))
            if r.ok and r.json().get("h"):
                return r.json()["h"]
            err = _err(r, "Facebook: o envio do arquivo falhou")
        except requests.RequestException as e:
            err = RuntimeError(f"Facebook: conexão caiu durante o envio ({e})")
        finally:
            rd.close()
        # Retoma de onde parou
        time.sleep(5 + attempt * 5)
        s = requests.get(f"{GRAPH}/{session}", headers={"Authorization": f"OAuth {token}"}, timeout=30)
        if not s.ok:
            raise err
        offset = int(s.json().get("file_offset") or 0)
    raise err


def facebook_upload_video(path: Path, title: str, description: str,
                          on_progress: ProgressFn | None = None) -> dict:
    import requests

    ext = path.suffix.lower()
    ftype = {".mp4": "video/mp4", ".mkv": "video/x-matroska", ".webm": "video/webm", ".mov": "video/quicktime"}.get(ext, "video/mp4")
    handle = _fb_session_upload(path, ftype, on_progress)
    page = env("FACEBOOK_PAGE_ID")
    r = requests.post(f"{GRAPH_VIDEO}/{page}/videos", data={
        "access_token": env("FACEBOOK_PAGE_TOKEN"), "title": title[:255], "description": description[:5000],
        "fbuploader_video_file_chunk": handle,
    }, timeout=120)
    if not r.ok:
        raise _err(r, "Facebook: não consegui publicar o vídeo na Página")
    vid = str(r.json().get("id") or "")
    return {"id": vid, "url": f"https://www.facebook.com/{page}/videos/{vid}" if vid else f"https://www.facebook.com/{page}"}


def facebook_publish_reel(path: Path, description: str) -> dict:
    """Publica um vídeo vertical curto (3 a 90 s) como Reel da Página."""
    import requests

    page, token = env("FACEBOOK_PAGE_ID"), env("FACEBOOK_PAGE_TOKEN")
    r = requests.post(f"{GRAPH}/{page}/video_reels", json={"upload_phase": "start", "access_token": token}, timeout=30)
    if not r.ok:
        raise _err(r, "Facebook: não consegui abrir o envio do Reel")
    vid = str(r.json()["video_id"])
    size = path.stat().st_size
    with open(path, "rb") as fh:
        r = requests.post(f"https://rupload.facebook.com/video-upload/{GRAPH_VERSION}/{vid}", data=fh,
                          headers={"Authorization": f"OAuth {token}", "offset": "0", "file_size": str(size)},
                          timeout=(30, 900))
    if not r.ok:
        raise _err(r, "Facebook: o envio do Reel falhou")
    r = requests.post(f"{GRAPH}/{page}/video_reels", params={
        "access_token": token, "video_id": vid, "upload_phase": "finish", "video_state": "PUBLISHED",
        "description": description[:2200],
    }, timeout=60)
    if not r.ok or not r.json().get("success", True):
        raise _err(r, "Facebook: não consegui publicar o Reel")
    return {"id": vid, "url": f"https://www.facebook.com/reel/{vid}"}


def facebook_stats(video_id: str, reel: bool = False) -> dict | None:
    import requests

    token = env("FACEBOOK_PAGE_TOKEN")
    if not token:
        return None
    metric = "blue_reels_play_count" if reel else "total_video_views"
    r = requests.get(f"{GRAPH}/{video_id}/video_insights", params={"metric": metric, "access_token": token}, timeout=30)
    out: dict = {}
    if r.ok:
        for m in r.json().get("data") or []:
            vals = m.get("values") or []
            if vals:
                out["views"] = vals[-1].get("value")
    r = requests.get(f"{GRAPH}/{video_id}", params={"fields": "likes.summary(true),comments.summary(true)",
                                                     "access_token": token}, timeout=30)
    if r.ok:
        d = r.json()
        out["likes"] = ((d.get("likes") or {}).get("summary") or {}).get("total_count")
        out["comments"] = ((d.get("comments") or {}).get("summary") or {}).get("total_count")
    return out or None


# ---------------------------------------------------------------- envio genérico

def upload_to(platform: str, path: Path, title: str, description: str, tags: list[str],
              on_progress: ProgressFn | None = None) -> dict:
    if not configured(platform):
        raise RuntimeError(missing_help(platform))
    if platform == "dailymotion":
        return dailymotion_upload(path, title, description, tags, on_progress)
    if platform == "facebook":
        return facebook_upload_video(path, title, description, on_progress)
    raise RuntimeError(missing_help(platform))
