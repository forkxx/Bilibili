"""Chama o yt-dlp com tentativas alternativas quando o YouTube recusa.

O YouTube às vezes responde "Video unavailable. This content isn't available" ou
"Sign in to confirm you're not a bot" para um vídeo público, dependendo da conta
(cookies), do IP e do cliente usado. Em vez de falhar de primeira, tenta:

  1. como configurado (com os cookies, se houver)
  2. sem os cookies (vídeo público não precisa de login; cookies marcados pelo
     YouTube às vezes atrapalham)
  3. com os cookies, forçando outros clientes do YouTube (web_safari, mweb)
  4. sem cookies, com esses mesmos clientes
"""

from __future__ import annotations

from typing import Callable, TypeVar

T = TypeVar("T")

# Mensagens que indicam bloqueio do IP/servidor pelo YouTube (não é problema do vídeo)
BLOCK_SIGNS = (
    "Failed to extract any player response",
    "confirm you’re not a bot", "confirm you're not a bot",
    "HTTP Error 429", "Too Many Requests",
    "This content isn’t available", "This content isn't available",
    # O YouTube mandou o vídeo para um servidor só com IPv6 e o runner do GitHub não tem IPv6:
    # outra execução (outra máquina/IP) costuma receber outro servidor
    "Address family for hostname not supported", "Network is unreachable",
    # Mesmo bloqueio de IP, com outra cara: 403 no vídeo/na API e "só imagens disponíveis"
    # (o YouTube não entrega nenhum formato de vídeo para o IP bloqueado)
    "HTTP Error 403", "Requested format is not available",
)


class YouTubeBlocked(RuntimeError):
    """O YouTube recusou o servidor em todas as tentativas (IP bloqueado/limitado)."""


def attempts(opts: dict) -> list[tuple[str, dict]]:
    out: list[tuple[str, dict]] = [("padrão", dict(opts))]
    has_cookies = bool(opts.get("cookiefile"))
    no_cookies = {k: v for k, v in opts.items() if k != "cookiefile"}
    alt_clients = {"youtube": {"player_client": ["web_safari", "mweb"]}}
    if has_cookies:
        out.append(("sem cookies", no_cookies))
    out.append((("com cookies, " if has_cookies else "") + "clientes web_safari/mweb",
                {**opts, "extractor_args": alt_clients}))
    if has_cookies:
        out.append(("sem cookies, clientes web_safari/mweb", {**no_cookies, "extractor_args": alt_clients}))
    return out


def run_with_fallbacks(opts: dict, action: Callable[[dict], T], log=print,
                       before_retry: Callable[[], None] | None = None) -> T:
    """Executa action(opts) e, se o yt-dlp falhar, repete com as variações acima."""
    import yt_dlp

    errors: list[str] = []
    tries = attempts(opts)
    for n, (label, o) in enumerate(tries, 1):
        if n > 1:
            log(f"[yt-dlp] tentativa {n}/{len(tries)}: {label}")
            if before_retry:
                before_retry()
        try:
            return action(o)
        except yt_dlp.utils.DownloadError as e:
            msg = str(e).strip()
            errors.append(f"{label}: {msg}")
            log(f"[yt-dlp] falhou ({label}): {msg}")
            # Erros que não mudam com outra tentativa
            if any(s in msg for s in ("Private video", "has been removed", "copyright claim",
                                      "account associated with this video has been terminated")):
                break
    blocked = errors and all(any(b in e for b in BLOCK_SIGNS) for e in errors)
    raise (YouTubeBlocked if blocked else RuntimeError)(errors[0] + (f"\n(+{len(errors) - 1} tentativa(s) alternativa(s) também falharam: "
                                    + " | ".join(errors[1:]) + ")" if len(errors) > 1 else ""))
