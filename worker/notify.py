"""Avisos no celular (Web Push): vídeo publicado, envio com erro ou vídeo recusado na análise da Bilibili.

O aparelho é cadastrado pelo site (Mais > Avisos no celular), que gera um código para colar no secret
PUSH_DEVICE. O repositório é público, por isso o código (endereço do aparelho + chave que assina os avisos)
só pode ficar em secret. Vários aparelhos: um código por linha. Sem o secret, nada acontece.

`python worker/notify.py --teste` manda um aviso de teste (workflow testar-aviso.yml).
"""
from __future__ import annotations

import base64
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PREFS = ROOT / "data" / "avisos.json"  # {"so_erros": true}, gravado pelo site
BAD_REVIEW = {"rejected", "blocked", "failed"}


def devices() -> list[dict]:
    out = []
    for code in os.environ.get("PUSH_DEVICE", "").split():
        try:
            d = json.loads(base64.urlsafe_b64decode(code + "=" * (-len(code) % 4)))
            out.append({"sub": {"endpoint": d["e"], "keys": {"p256dh": d["p"], "auth": d["a"]}}, "key": d["k"]})
        except Exception:  # noqa: BLE001
            print("[aviso] um dos códigos do secret PUSH_DEVICE não vale: copie de novo no site.", flush=True)
    return out


def only_errors() -> bool:
    try:
        return bool(json.loads(PREFS.read_text("utf-8")).get("so_erros"))
    except (OSError, ValueError, AttributeError):
        return False


def message_for(old: dict, new: dict) -> dict | None:
    """O aviso que essa mudança no item merece (ou None)."""
    title = new.get("title") or (new.get("yt") or {}).get("title") or "Vídeo"
    if new.get("status") != old.get("status"):
        if new.get("status") == "error":
            return {"title": "O envio falhou", "body": title, "tag": f"v-{new.get('id')}", "erro": True}
        if new.get("status") == "done":
            return {"title": "Enviado para a Bilibili", "body": title, "tag": f"v-{new.get('id')}", "erro": False}
    kind = (new.get("review") or {}).get("kind")
    if kind in BAD_REVIEW and kind != (old.get("review") or {}).get("kind"):
        return {"title": "A Bilibili recusou um vídeo", "body": title, "tag": f"r-{new.get('id')}", "erro": True}
    return None


def send(msg: dict) -> int:
    """Manda para todos os aparelhos. Devolve quantos receberam; nunca derruba quem chamou."""
    devs = devices()
    if not devs:
        return 0
    try:
        from pywebpush import WebPushException, webpush
    except ImportError:
        print("[aviso] pywebpush não está instalado.", flush=True)
        return 0
    owner = os.environ.get("GITHUB_REPOSITORY", "").split("/")[0].lower() or "github"
    ok = 0
    for d in devs:
        try:
            webpush(d["sub"], json.dumps(msg, ensure_ascii=False), vapid_private_key=d["key"],
                    vapid_claims={"sub": f"https://{owner}.github.io"}, ttl=86400, timeout=15)
            ok += 1
        except WebPushException as e:
            code = getattr(e.response, "status_code", None)
            # Não imprime o erro inteiro: ele traz o endereço do aparelho e o log é público
            print("[aviso] o aparelho não aceita mais avisos: ative de novo no site." if code in (404, 410)
                  else f"[aviso] não consegui avisar o celular (código {code}).", flush=True)
        except Exception as e:  # noqa: BLE001
            print(f"[aviso] não consegui avisar o celular ({type(e).__name__}).", flush=True)
    return ok


def item_changed(old: dict, new: dict) -> None:
    try:
        msg = message_for(old, new)
        if msg and (msg["erro"] or not only_errors()):
            send(msg)
    except Exception as e:  # noqa: BLE001
        print(f"[aviso] falhou ({type(e).__name__}).", flush=True)


if __name__ == "__main__" and "--teste" in sys.argv:
    if not devices():
        sys.exit("Falta o secret PUSH_DEVICE (veja Avisos no celular no README).")
    n = send({"title": "Avisos funcionando", "body": "É assim que a Vitrine vai avisar você.", "tag": "teste"})
    print(f"[aviso] teste recebido por {n} aparelho(s).")
    sys.exit(0 if n else 1)
