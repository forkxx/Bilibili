"""Texto dos cortes: lista de nomes, correções da legenda e sugestão de títulos curtos."""

from __future__ import annotations

import json
import os
import re

# Valem enquanto você não salvar a sua lista no site (cópia em docs/shorts.js: DEFAULT_NAMES)
DEFAULT_NAMES = ["Warcraft 3", "Age of Empires 2", "Forkão", "Goku", "Blade Master", "Demon Hunter", "Fortitude"]
# Erros que o Whisper já cometeu nas suas lives: [ouviu, certo]
BASE_FIXES = [[w, "Warcraft 3"] for w in
              ("orcash 3", "warcrash 3", "wargash 3", "crash 3", "cash 3", "arcrash 3", "warcash 3", "orgash 3",
               "war crash 3", "war craft 3", "uorcraft 3", "warcraft três")] + \
             [["off empires", "of Empires"], ["age of empire 2", "Age of Empires 2"]]


def names_of(prefs: dict | None) -> list[str]:
    n = (prefs or {}).get("names")
    return [str(x).strip() for x in (DEFAULT_NAMES if n is None else n) if str(x).strip()]


def fixes_of(prefs: dict | None) -> list[list[str]]:
    mine = [f for f in (prefs or {}).get("fixes") or [] if len(f) == 2 and f[0] and f[1]]
    return mine + BASE_FIXES


def _norm(w: str) -> str:
    return re.sub(r"^\W+|\W+$", "", w).lower()


def spread(texts: list[str], t0: float, t1: float) -> list[list]:
    """Distribui palavras no tempo, cada uma com um pedaço proporcional ao tamanho."""
    total = sum(len(t) + 1 for t in texts) or 1
    out, at = [], t0
    for t in texts:
        end = at + (t1 - t0) * (len(t) + 1) / total
        out.append([round(at, 2), round(end, 2), t])
        at = end
    return out


def fix_words(words: list, fixes: list[list[str]]) -> list:
    """Troca o que o Whisper ouviu errado pelo certo, mantendo os tempos e a pontuação do fim."""
    rules = sorted(((tuple(_norm(x) for x in w.split()), r.split()) for w, r in fixes), key=lambda x: -len(x[0]))
    out, i = [], 0
    keys = [_norm(w[2]) for w in words]
    while i < len(words):
        for pat, right in rules:
            k = len(pat)
            if pat and tuple(keys[i:i + k]) == pat:
                tail = re.search(r"\W*$", words[i + k - 1][2]).group(0)
                new = right[:-1] + [right[-1] + tail]
                if len(new) == k:
                    out += [[words[i + n][0], words[i + n][1], t] for n, t in enumerate(new)]
                else:
                    out += spread(new, words[i][0], words[i + k - 1][1])
                i += k
                break
        else:
            out.append(words[i])
            i += 1
    return out


def fix_segments(segments: list, fixes: list[list[str]]) -> list:
    out = []
    for s0, s1, text, words in segments:
        new = fix_words(words, fixes)
        out.append([s0, s1, " ".join(w[2] for w in new) if words and new != words else text, new])
    return out


def apply_edits(words: list, edits: list | None) -> list:
    """Frases que você corrigiu no site: [início, fim, texto novo]. Texto vazio tira a frase da legenda."""
    for t0, t1, text in edits or []:
        t0, t1 = float(t0), float(t1)
        inside = [w for w in words if t0 - 0.02 <= w[0] < t1]
        new = str(text).split()
        if not inside and not new:
            continue
        if len(new) == len(inside):
            rep = [[w[0], w[1], t] for w, t in zip(inside, new)]
        else:
            rep = spread(new, t0, t1)
        words = sorted([w for w in words if not t0 - 0.02 <= w[0] < t1] + rep, key=lambda w: w[0])
    return words


# ---------------------------------------------------------------- títulos

CLAUDE_MODEL = os.environ.get("CLAUDE_MODEL") or "claude-opus-5-5"
TITLE_MAX = 60

RULES = f"""Você escreve títulos para cortes verticais (Shorts, Reels, TikTok) de um streamer brasileiro que joga e narra
jogos de estratégia (Warcraft 3, Age of Empires 2). Para cada corte você recebe a transcrição automática da fala, que
pode ter erros de reconhecimento.

- Dê 3 opções por corte, em português do Brasil, do jeito que gente fala, com no máximo 45 caracteres cada (nunca mais de {TITLE_MAX}).
- A primeira é a recomendada. As outras duas mudam o ângulo (a piada, o lance, a pergunta), não só a ordem das palavras.
- Diga o que acontece no corte. Não invente lance, resultado nem nome que não esteja na fala; na dúvida, use a frase
  mais forte dita por ele.
- Sem hashtag, sem emoji, sem aspas, sem ponto final. Só a primeira letra e os nomes próprios em maiúscula."""

SCHEMA = {
    "type": "object",
    "properties": {"clips": {"type": "array", "items": {
        "type": "object",
        "properties": {"id": {"type": "string"},
                       "titles": {"type": "array", "items": {"type": "string"}, "description": "Exatamente 3 opções"}},
        "required": ["id", "titles"], "additionalProperties": False}}},
    "required": ["clips"], "additionalProperties": False,
}


def suggest_titles(video_title: str, clips: list[dict], names: list[str], liked: list[str] | None = None) -> dict[str, list[str]]:
    """Três títulos por corte ({id: [títulos]}). Precisa do secret ANTHROPIC_API_KEY, o mesmo dos títulos em chinês."""
    if not os.environ.get("ANTHROPIC_API_KEY"):
        raise RuntimeError("Falta o secret ANTHROPIC_API_KEY no GitHub para sugerir títulos")
    import anthropic

    data = [{"id": c["id"], "fala": (c.get("text") or "")[:900]} for c in clips]
    prompt = [f"Vídeo de onde saíram os cortes: {video_title}", "Nomes que aparecem nas lives: " + ", ".join(names)]
    if liked:
        prompt.append("Títulos que ele já usou, para seguir o tom: " + " | ".join(liked[:12]))
    prompt.append("Cortes:\n" + json.dumps(data, ensure_ascii=False))
    client = anthropic.Anthropic(timeout=300)
    kw = dict(model=CLAUDE_MODEL, max_tokens=16000, system=RULES,
              messages=[{"role": "user", "content": "\n\n".join(prompt)}],
              output_config={"effort": "medium", "format": {"type": "json_schema", "schema": SCHEMA}})
    try:
        # Se o modelo principal recusar por engano, a API refaz o pedido num modelo reserva
        resp = client.beta.messages.create(betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kw)
    except TypeError:
        resp = client.messages.create(**kw)
    if resp.stop_reason != "end_turn":
        raise RuntimeError(f"O Claude não terminou a resposta ({resp.stop_reason})")
    out = {}
    for c in json.loads(next(b.text for b in resp.content if b.type == "text"))["clips"]:
        titles = []
        for t in c["titles"]:
            t = " ".join(str(t).split()).strip(" .\"“”")
            if t and len(t) <= TITLE_MAX and t not in titles:
                titles.append(t)
        if titles:
            out[c["id"]] = titles[:3]
    return out
