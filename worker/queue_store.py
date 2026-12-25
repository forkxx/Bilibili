"""Leitura e gravação da fila, dividida em dois arquivos (só biblioteca padrão).

- queue/queue.json: o que ainda dá trabalho (na espera, rascunho, aprovado, subindo, erro e enviados que a Bilibili
  ainda está analisando ou que faltam em outra plataforma). É o arquivo que o site grava a cada ação: fica leve.
- queue/sent.json: vídeos enviados e resolvidos. Só muda quando mais um termina.

Quem usa `load()` recebe tudo junto, como se fosse um arquivo só; `write()` separa de novo. Se o mesmo vídeo estiver
nos dois (uma gravação que parou no meio), vale o de queue.json.
"""

from __future__ import annotations

import json
from datetime import timedelta
from pathlib import Path

import due

ROOT = Path(__file__).resolve().parent.parent
QUEUE_REL = "queue/queue.json"
SENT_REL = "queue/sent.json"


def _read(root: Path, rel: str) -> dict:
    data = json.loads((root / rel).read_text("utf-8"))
    data.setdefault("items", [])
    return data


def _read_sent(root: Path) -> dict:
    # Sem o arquivo é a primeira vez; com o arquivo estragado, o erro sobe: gravar por cima apagaria o histórico
    return _read(root, SENT_REL) if (root / SENT_REL).exists() else {"items": []}


def _dump(data: dict) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + "\n"


def settled(item: dict) -> bool:
    """Enviado e sem mais nada para o worker fazer: pode ir para sent.json."""
    if item.get("status") != "done":
        return False
    if any((t or {}).get("status") in ("pending", "uploading") for t in (item.get("targets") or {}).values()):
        return False
    review = item.get("review") or {}
    if review.get("recheck"):
        return False
    if review.get("kind") in due.REVIEW_FINAL:
        return True
    if review.get("kind") == "scheduled":
        pub = due.parse_dt(item.get("publish_at")) or due.parse_dt(item.get("scheduled_dtime"))
        return not pub or due.now() - pub >= timedelta(days=3)
    up = due.parse_dt(item.get("uploaded_at"))
    return not up or due.now() - up >= timedelta(days=due.REVIEW_DAYS)


def load(root: Path = ROOT) -> dict:
    data = _read(root, QUEUE_REL)
    ids = {i.get("id") for i in data["items"]}
    data["items"] = [i for i in _read_sent(root)["items"] if i.get("id") not in ids] + data["items"]
    return data


def write(data: dict, root: Path = ROOT) -> None:
    sent = {"items": [i for i in data["items"] if settled(i)]}
    rest = {**data, "items": [i for i in data["items"] if not settled(i)]}
    # Os enviados primeiro: se parar no meio, o vídeo fica nos dois arquivos, nunca em nenhum
    for rel, d in ((SENT_REL, sent), (QUEUE_REL, rest)):
        path, text = root / rel, _dump(d)
        if not path.exists() or path.read_text("utf-8") != text:
            path.write_text(text, "utf-8")


def to_archive(root: Path = ROOT) -> int:
    """Quantos enviados e resolvidos ainda estão em queue.json."""
    try:
        return sum(settled(i) for i in _read(root, QUEUE_REL)["items"])
    except (OSError, ValueError):
        return 0


def archive() -> int:
    """Passa para sent.json os enviados que já se resolveram e faz push. Devolve quantos passaram."""
    import os
    import subprocess
    import time

    if os.environ.get("NO_PUSH") == "1":  # teste local: só separa os arquivos, sem mexer no git
        n = to_archive()
        if n:
            write(load())
        return n
    branch = os.environ.get("BRANCH", "main")

    def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
        return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)

    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    for attempt in range(6):
        git("fetch", "--quiet", "origin")
        git("reset", "--quiet", "--hard", "origin/" + branch)
        n = to_archive()
        if not n:
            return 0
        write(load())
        git("add", QUEUE_REL, SENT_REL)
        git("commit", "--quiet", "-m", f"fila: {n} enviado(s) guardado(s) em {SENT_REL}")
        if git("push", "--quiet", "origin", "HEAD:" + branch, check=False).returncode == 0:
            return n
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar a fila no repositório")


if __name__ == "__main__":
    print(f"[fila] {archive()} vídeo(s) passaram para {SENT_REL}")
