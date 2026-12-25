"""Escolha dos trechos: palavras que valem ponto, tamanho do corte pela história e a nota que aprende com as escolhas.

Só usa numpy dentro das funções, para poder ser importado antes de instalar as dependências.
O aprendizado (`learn` e `learned_points`) tem uma cópia em docs/cortes-ajustes.js, que recalcula a nota na hora em que você
salva ou descarta: mudou aqui, mude lá.
"""

from __future__ import annotations

import math
import re

# Expressões de reação (pt/en). Quanto mais comum a palavra é nas suas lives, menos ela vale (veja hype_weights).
# "vamos", "mano", "gg" e "acabou" ficaram de fora: são do vocabulário normal de quem narra e não marcam lance nenhum.
HYPE_WORDS = [
    "nossa", "caramba", "caraca", "meu deus", "olha isso", "olha só", "que isso", "não acredito", "não é possível",
    "inacreditável", "incrível", "absurdo", "insano", "impressionante", "sensacional", "que jogada", "que lance",
    "jogaço", "lindo", "linda", "perfeito", "perfeita", "morreu", "destruiu", "destruído", "massacre", "virou",
    "virada", "rapaz", "socorro", "cuidado", "corre", "toma", "cala a boca", "errei", "errado", "errada", "maluco",
    "desgraça", "merda", "porra", "caralho", "cacete", "eita", "vixe", "que susto", "tá doido", "tá louco", "ladrão",
    "kkk", "haha", "hahaha", "wow", "omg", "oh my god", "insane", "let's go",
]
# Também aparecem em explicação calma ("deu uma posição errada", "o erro que virou"): valem menos da metade
MILD_WORDS = {"errado", "errada", "virou", "cuidado", "perfeito", "perfeita", "toma", "corre", "morreu", "let's go"}
HYPE_RE = re.compile(r"(?<!\w)(" + "|".join(re.escape(w) for w in sorted(HYPE_WORDS, key=len, reverse=True)) + r")(?!\w)",
                     re.IGNORECASE)

MAX_CLIPS = 15   # teto por vídeo (uma live muito boa)
MIN_CLIPS = 2    # mesmo numa live fraca, mostra os dois melhores
MIN_SCORE = 60   # abaixo disso o trecho não vira sugestão


def hype_weights(texts: list[str], hours: float) -> dict[str, float]:
    """Peso de cada expressão pela frequência nas suas transcrições: dita a toda hora vale quase nada, rara vale 1."""
    if hours < 0.5:
        return {}
    n: dict[str, int] = {}
    for t in texts:
        for m in HYPE_RE.findall(t):
            n[m.lower()] = n.get(m.lower(), 0) + 1
    return {w: round(1 / (1 + (c / hours) / 2), 3) for w, c in n.items()}


def hype_points(text: str, weights: dict[str, float]) -> float:
    """Pontos de reação de uma fala. Exclamação ajuda pouco: o Whisper põe em qualquer lugar."""
    seen: dict[str, float] = {}
    for m in HYPE_RE.findall(text):
        w = m.lower()
        seen[w] = weights.get(w, 1.0) * (0.4 if w in MILD_WORDS else 1)
    return sum(seen.values()) + 0.2 * min(2, text.count("!"))


# ---------------------------------------------------------------- tamanho pela história

CONT_RE = re.compile(r"^(e|aí|então|mas|porque|que|ou|só que|daí|pra|para)\b", re.IGNORECASE)


def sentences(segments: list) -> list[tuple[float, float, str, float, float]]:
    """Frases (início, fim, texto, pausa antes, pausa depois), a partir das palavras com tempo."""
    raw: list[list] = []
    for s0, s1, text, words in segments:
        ws = words or [[s0, s1, text]]
        for w0, w1, w in ws:
            last = raw[-1] if raw else None
            if last is None or w0 - last[1] >= 0.8 or last[2].endswith((".", "!", "?", "…")):
                raw.append([w0, w1, w])
            else:
                last[1], last[2] = w1, f"{last[2]} {w}"
    out = []
    for i, (a, b, t) in enumerate(raw):
        before = a - raw[i - 1][1] if i else 9.0
        after = raw[i + 1][0] - b if i + 1 < len(raw) else 9.0
        out.append((a, b, t, max(0.0, before), max(0.0, after)))
    return out


def peaks(score, spacing: int = 12, limit: int = 160) -> list[int]:
    """Segundos em que a nota tem um pico, do maior para o menor, separados por pelo menos `spacing` segundos."""
    import numpy as np

    taken = np.zeros(len(score), bool)
    out = []
    for t in np.argsort(-np.asarray(score), kind="stable"):
        if taken[t]:
            continue
        out.append(int(t))
        taken[max(0, t - spacing):t + spacing + 1] = True
        if len(out) >= limit:
            break
    return out


def story_window(t: int, score, sents: list, mn: int, mx: int, lead: float = 3.0, tail: float = 2.0) -> tuple[float, float]:
    """Trecho em volta do momento t: começa na frase que prepara e termina quando o assunto fecha.

    Cada segundo acima do normal da live soma e cada segundo parado desconta, então o corte cresce enquanto a
    história rende. Começar e terminar numa pausa vale ponto; começar em "e", "aí", "então" perde.
    `lead` e `tail`: folga mínima antes e depois do momento (cresce com os seus "Começou no meio" e "Acabou antes").
    """
    import numpy as np

    score = np.asarray(score, dtype=float)
    n = len(score)
    base = float(np.percentile(score, 60)) if n else 0.0
    cs = np.concatenate([[0], np.cumsum(score - base)])

    def gain(a: float, b: float) -> float:
        a, b = int(max(0, min(n, a))), int(max(0, min(n, b)))
        return float(np.clip((cs[b] - cs[a]) / (mx * 0.12), -1, 1))

    near = [s for s in sents if s[1] > t - mx and s[0] < t + mx]
    starts = [s for s in near if s[0] <= t - min(lead, 1) and t - s[0] <= mx - tail]
    ends = [s for s in near if s[1] >= t + min(tail, 1)]
    best, best_v = None, -9.0
    for s in starts:
        a = max(0.0, s[0] - 0.3)
        sv = 0.25 * min(s[3], 2.0) / 2 - (0.12 if CONT_RE.match(s[2]) else 0) - 0.05 * max(0.0, lead - (t - a))
        for e in ends:
            b = min(float(n), e[1] + min(0.6, max(0.25, e[4] / 2)))
            size = b - a
            if size > mx or size < mn:
                continue
            closed = 0.25 * min(e[4], 2.0) / 2 + (0.05 if e[2].endswith((".", "!", "?")) else 0) - 0.05 * max(0.0, tail - (b - t))
            v = 0.6 * gain(a, b) + sv + closed - 0.1 * abs((t - a) / size - 0.6)
            if v > best_v:
                best, best_v = (a, b), v
    if best is None:  # sem frases ali (música, silêncio): o tamanho mínimo com o momento a 60%
        a = max(0.0, min(n - mn, t - mn * 0.6))
        best = (a, min(float(n), a + mn))
    return round(best[0], 1), round(best[1], 1)


# ---------------------------------------------------------------- o que cada corte tem (para aprender com as escolhas)

TAGS = ("reacao", "grito", "nomes", "conversa", "chat", "clipe", "curto", "longo")


def clip_tags(clip: dict, names: list[str], weights: dict[str, float], shout: float = 0.0) -> list[str]:
    text, size = clip.get("text") or "", float(clip["end"]) - float(clip["start"])
    reasons = " ".join(clip.get("reasons") or [])
    out = []
    react = hype_points(text, weights) >= 0.6
    if react:
        out.append("reacao")
    if shout >= 0.7:
        out.append("grito")
    # Nome de gente ou de herói (os jogos da lista têm número: "Warcraft 3")
    if any(re.search(rf"(?<!\w){re.escape(n)}(?!\w)", text, re.IGNORECASE) for n in names if not re.search(r"\d", n)):
        out.append("nomes")
    if not react and shout < 0.7 and len(text.split()) / max(1.0, size) >= 1.6:
        out.append("conversa")
    if "Chat:" in reasons:
        out.append("chat")
    if "do público na Twitch" in reasons:
        out.append("clipe")
    if size < 25:
        out.append("curto")
    elif size > 40:
        out.append("longo")
    return out


def reviewed(data: dict) -> list[tuple[list[str], bool, str | None]]:
    """Cortes que você já julgou: (características, ficou?, motivo do descarte). `prefs.past` guarda os que saíram da lista."""
    out = [(list(p[0]), bool(p[1]), p[2] if len(p) > 2 else None) for p in (data.get("prefs") or {}).get("past") or []]
    for j in data.get("items") or []:
        for c in j.get("clips") or []:
            v = verdict(c)
            if v:
                out.append(v)
    return out


def verdict(c: dict) -> tuple[list[str], bool, str | None] | None:
    if c.get("manual") or c.get("tags") is None:
        return None
    if c.get("status") == "rejected":
        return list(c["tags"]), False, c.get("why")
    if c.get("saved_at") or c.get("status") in ("approved", "rendering", "done"):
        return list(c["tags"]), True, None
    return None


def learn(rows: list[tuple[list[str], bool, str | None]]) -> dict[str, int]:
    """Quantos pontos cada característica soma ou tira, comparando com o quanto você costuma salvar no geral.

    "Começou no meio" e "Acabou antes" falam do recorte, não do assunto: não descontam (mudam a folga, veja `slack`).
    """
    kept = sum(1 for _, ok, _ in rows if ok)
    lost = sum(1 for _, ok, why in rows if not ok and why not in ("inicio", "fim"))
    if kept + lost < 10:
        return {}
    p = (kept + 1) / (kept + lost + 2)
    out = {}
    for tag in TAGS:
        k = l = 0.0
        for tags, ok, why in rows:
            if tag not in tags or (not ok and why in ("inicio", "fim")):
                continue
            if ok:
                k += 1
            else:
                l += 2 if (why == "conversa" and tag == "conversa") or (why == "graca" and tag != "conversa") else 1
        a = 8.0  # quanto pesa a média geral enquanto há poucos exemplos
        lo = math.log((k + a * p) / (l + a * (1 - p))) - math.log(p / (1 - p))
        pts = max(-12, min(12, math.floor(5 * lo + 0.5)))
        if pts:
            out[tag] = pts
    return out


def learned_points(tags: list[str], model: dict[str, int]) -> int:
    return max(-20, min(20, sum(model.get(t, 0) for t in tags or [])))


def slack(rows: list[tuple[list[str], bool, str | None]]) -> tuple[float, float]:
    """Folga antes e depois do momento: cresce 1,5 s a cada "Começou no meio" / "Acabou antes" (até 12 s)."""
    a = sum(1 for _, _, why in rows if why == "inicio")
    b = sum(1 for _, _, why in rows if why == "fim")
    return min(12.0, 3 + 1.5 * a), min(10.0, 2 + 1.5 * b)
