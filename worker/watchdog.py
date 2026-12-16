"""Roda uma etapa do yt-dlp num processo separado e mata se ela travar.

O yt-dlp às vezes fica parado para sempre sem dar erro (conexão que não responde,
o deno resolvendo o desafio JS do YouTube que nunca termina...). Aí o vídeo fica
horas em "baixando do YouTube" até o GitHub matar a execução no tempo limite, e o
item fica preso como "Enviando".

Aqui a etapa roda num processo filho (com os processos que ele abrir, como deno e
ffmpeg, no mesmo grupo). O filho chama `beat()` quando há avanço de verdade: bytes
novos baixados ou uma linha de log normal do yt-dlp. Linhas de erro/nova tentativa
("Retrying", "Skipping fragment"...) não contam, porque o yt-dlp pode passar horas
repetindo isso sem baixar nada. Se ficar `stall` segundos sem avanço, o pai mata o
grupo inteiro e levanta `Stalled`.
"""

from __future__ import annotations

import multiprocessing as mp
import os
import pickle
import signal
import tempfile
import time
from typing import Callable, TypeVar

T = TypeVar("T")

_ctx = mp.get_context("fork")
_last = _ctx.Value("d", 0.0, lock=False)  # horário do último sinal de vida (compartilhado com o filho)
# O yt-dlp avisou que os cookies do YouTube venceram (o filho marca, o pai lê)
cookies_expired = _ctx.Value("b", 0, lock=False)


class Stalled(RuntimeError):
    """A etapa ficou parada tempo demais sem nenhum sinal de vida e foi interrompida."""


def beat() -> None:
    _last.value = time.time()


# Linhas que o yt-dlp repete enquanto não consegue baixar: não são sinal de vida
NOT_PROGRESS = ("Got error", "Retrying", "Skipping fragment", "fragment not found", "Giving up", "ERROR")


class YdlLogger:
    """Logger do yt-dlp: imprime igual ao padrão e marca sinal de vida nas linhas normais."""

    def debug(self, msg: str) -> None:
        if not any(s in msg for s in NOT_PROGRESS):
            beat()
        print(msg, flush=True)

    info = debug

    def warning(self, msg: str) -> None:
        if "cookies are no longer valid" in msg:
            cookies_expired.value = 1
        print(f"WARNING: {msg}", flush=True)

    def error(self, msg: str) -> None:
        print(msg, flush=True)


def run_watched(fn: Callable[[], T], stall: float, log=print, poll: float = 5.0) -> T:
    """Executa fn() num processo filho; mata e levanta Stalled se ficar `stall` s sem beat()."""
    fd, out = tempfile.mkstemp(prefix="watchdog-", suffix=".pickle")
    os.close(fd)

    def child() -> None:
        os.setpgrp()  # deno/ffmpeg abertos pelo yt-dlp ficam no mesmo grupo para morrerem juntos
        try:
            result = ("ok", fn())
        except BaseException as e:  # noqa: BLE001
            result = ("err", e)
        try:
            data = pickle.dumps(result)
        except Exception:  # noqa: BLE001
            data = pickle.dumps(("err", RuntimeError(str(result[1]))))
        with open(out, "wb") as fh:
            fh.write(data)
        os._exit(0)

    beat()
    proc = _ctx.Process(target=child, daemon=True)
    proc.start()
    try:
        while True:
            proc.join(poll)
            if proc.exitcode is not None:
                break
            idle = time.time() - _last.value
            if idle > stall:
                log(f"[watchdog] {idle / 60:.0f} min sem nenhum sinal de vida; interrompendo")
                _kill(proc.pid)
                proc.join(10)
                raise Stalled(f"ficou {idle / 60:.0f} minutos sem baixar nada")
        try:
            with open(out, "rb") as fh:
                kind, value = pickle.loads(fh.read())
        except (OSError, EOFError, pickle.UnpicklingError):
            raise RuntimeError(f"o processo do download terminou sem resultado (código {proc.exitcode})")
        if kind == "err":
            raise value
        return value
    finally:
        if proc.exitcode is None:
            _kill(proc.pid)
        try:
            os.unlink(out)
        except OSError:
            pass


def _kill(pid: int) -> None:
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(pid, sig)
        except (ProcessLookupError, PermissionError):
            return
        time.sleep(2)
