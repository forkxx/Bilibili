"""Decide se a execução do "Processar fila" tem algo a fazer (só biblioteca padrão).

Usado pelo passo "Verificar se há algo a fazer" do workflow (antes de instalar qualquer coisa)
e pelo worker. Rodando direto, imprime work=true/false para o $GITHUB_OUTPUT.
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Envio para a Bilibili pausado: a fila fica guardada, mas nada é buscado, baixado nem enviado, nem o que está
# aprovado ou agendado. Para voltar: False aqui e BILI_OFF = false em docs/pausa.js.
BILIBILI_PAUSED = True

# A Bilibili aceita publicação agendada até 15 dias depois do envio: antes disso não há o que enviar
SCHEDULE_WINDOW = timedelta(days=15)
# Por quanto tempo depois do envio acompanhar a análise (审核) da Bilibili
REVIEW_DAYS = 7
REVIEW_MIN_GAP = timedelta(minutes=20)
# Estados da análise que não mudam mais sozinhos
REVIEW_FINAL = {"live", "rejected", "blocked", "failed", "removed", "unknown"}


def parse_dt(value) -> datetime | None:
    if not value:
        return None
    try:
        if isinstance(value, (int, float)):
            return datetime.fromtimestamp(value, timezone.utc)
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def now() -> datetime:
    return datetime.now(timezone.utc)


def ready_due(item: dict) -> bool:
    """Aprovado e já dentro da janela em que dá para enviar (ou sem agendamento)."""
    if item.get("status") != "ready":
        return False
    retry = parse_dt(item.get("next_try_at"))
    if retry and retry > now():
        return False
    pub = parse_dt(item.get("publish_at"))
    return pub is None or pub - now() <= SCHEDULE_WINDOW


def targets_pending(item: dict) -> bool:
    """Já está na Bilibili, mas falta Dailymotion/Facebook e o horário já chegou."""
    if item.get("status") != "done":
        return False
    if not any((t or {}).get("status") == "pending" for t in (item.get("targets") or {}).values()):
        return False
    pub = parse_dt(item.get("publish_at"))
    return pub is None or pub <= now()


def review_due(item: dict) -> bool:
    """Vale consultar a análise da Bilibili para este vídeo agora?"""
    if item.get("status") != "done" or not (item.get("bvid") or item.get("title")):
        return False
    r = item.get("review") or {}
    if r.get("recheck"):
        return True
    checked = parse_dt(r.get("checked_at"))
    if checked and now() - checked < REVIEW_MIN_GAP:
        return False
    kind = r.get("kind")
    if kind in REVIEW_FINAL:
        return False
    if kind == "scheduled":
        # Aprovado e agendado: confere de novo depois do horário de publicação
        pub = parse_dt(item.get("publish_at")) or parse_dt(item.get("scheduled_dtime"))
        return bool(pub and pub <= now() and now() - pub < timedelta(days=3))
    up = parse_dt(item.get("uploaded_at"))
    return bool(up and now() - up < timedelta(days=REVIEW_DAYS))


def catalog_requests() -> list[dict]:
    try:
        data = json.loads((ROOT / "queue" / "catalog.json").read_text("utf-8"))
    except (OSError, ValueError):
        return []
    return data.get("requests") or []


def has_work() -> bool:
    try:
        items = json.loads((ROOT / "queue" / "queue.json").read_text("utf-8")).get("items", [])
    except (OSError, ValueError):
        items = []
    # "uploading" aqui é sempre de uma execução que morreu no meio (só uma roda por vez): o worker destrava
    if BILIBILI_PAUSED:
        # Só o que já está na Bilibili: outras plataformas pendentes e o resultado da análise
        return any(targets_pending(i) or review_due(i) for i in items)
    if any(i.get("status") in ("new", "uploading") or ready_due(i) or targets_pending(i) or review_due(i) for i in items):
        return True
    return any(r.get("status") == "new" for r in catalog_requests())


def next_retry() -> datetime | None:
    """Horário da próxima nova tentativa marcada (vídeo novo ou aprovado esperando o YouTube liberar)."""
    if BILIBILI_PAUSED:
        return None
    try:
        items = json.loads((ROOT / "queue" / "queue.json").read_text("utf-8")).get("items", [])
    except (OSError, ValueError):
        return None
    times = [parse_dt(i.get("next_try_at")) for i in items if i.get("status") in ("new", "ready")]
    times = [t for t in times if t]
    if not times:
        return None
    # Nunca menos de 15 min à frente, para não disparar execuções em sequência
    return max(min(times), now() + timedelta(minutes=15))


if __name__ == "__main__":
    import sys

    if "--next-retry" in sys.argv:
        t = next_retry()
        print(t.astimezone(timezone.utc).replace(microsecond=0).isoformat() if t else "")
    else:
        print("work=" + ("true" if has_work() else "false"))
