"""Prefixo do jogo no começo do título, no formato que o público chinês da Bilibili busca.

"WARCRAFT 3: Fulano vs. Ciclano" -> "【魔兽争霸3】Fulano vs. Ciclano". Só troca o prefixo; o resto do título fica igual.
As mesmas regras estão em docs/prefixos.js (GAME_PREFIX_RULES); mude os dois juntos.
"""

from __future__ import annotations

import re

# (padrão do nome do jogo no começo do título, prefixo novo). Os mais específicos primeiro.
RULES: list[tuple[str, str]] = [
    (r"warcraft\s*(?:3|iii)(?:\s*[:：-]?\s*(?:reforged|remastered|the\s+frozen\s+throne|tft))?|war\s*3|wc\s*3", "【魔兽争霸3】"),
    (r"age\s+of\s+empires\s*(?:2|ii)(?:\s*[:：-]?\s*(?:de|definitive\s+edition|hd))?|aoe\s*(?:2|ii)(?:\s*[:：-]?\s*de)?", "【帝国时代2】"),
    (r"age\s+of\s+empires\s*(?:3|iii)(?:\s*[:：-]?\s*(?:de|definitive\s+edition))?|aoe\s*(?:3|iii)(?:\s*[:：-]?\s*de)?", "【帝国时代3】"),
    (r"age\s+of\s+empires\s*(?:4|iv)|aoe\s*(?:4|iv)", "【帝国时代4】"),
    (r"age\s+of\s+mythology(?:\s*[:：-]?\s*(?:retold|extended\s+edition))?|aom(?:\s*[:：-]?\s*retold)?", "【神话时代】"),
    (r"(?:(?:the\s+)?lord\s+of\s+the\s+rings\s*[:：-]?\s*)?(?:the\s+)?battle\s+for\s+middle[\s-]*earth\s*(?:2|ii)|bfme\s*(?:2|ii)", "【中土之战2】"),
    (r"starcraft\s*(?:2|ii)|sc\s*2", "【星际争霸2】"),
    (r"starcraft(?:\s*[:：-]?\s*(?:brood\s+war|remastered))?", "【星际争霸】"),
    (r"dota\s*2", "【DOTA2】"),
    (r"9\s+kings", "【9 Kings】"),
]

# Nome do jogo no começo + separador (":", "：", "|", "-") ou entre colchetes ([WARCRAFT 3] / 【WARCRAFT 3】)
_COMPILED = [
    (re.compile(rf"^\s*(?:[\[【]\s*(?:{pat})\s*[\]】]\s*[:：|｜-]?|(?:{pat})\s*[:：|｜]|(?:{pat})\s+-)\s*", re.I), new)
    for pat, new in RULES
]
_NEW = tuple(new for _, new in RULES)


def apply(title: str) -> str:
    """Título com o prefixo do jogo trocado pelo formato chinês (igual se não reconhecer o jogo)."""
    t = title or ""
    if t.lstrip().startswith(_NEW):
        return t
    for rx, new in _COMPILED:
        m = rx.match(t)
        if m and t[m.end():].strip():
            return new + t[m.end():]
    return t


def strip(title: str) -> str:
    """Título sem o prefixo do jogo (antigo ou novo), para comparar vídeos de antes e depois da troca."""
    t = (title or "").lstrip()
    for new in _NEW:
        if t.startswith(new):
            return t[len(new):].lstrip()
    for rx, _new in _COMPILED:
        m = rx.match(t)
        if m and t[m.end():].strip():
            return t[m.end():]
    return t


def match_key(title: str) -> str:
    """Chave para reconhecer o mesmo vídeo no YouTube e na Bilibili: sem prefixo do jogo, primeiros 50 caracteres,
    sem espaços, pontuação e maiúsculas. Os 50 cobrem o título cortado em 80 na Bilibili com o prefixo antigo mais
    longo ("AGE OF MYTHOLOGY RETOLD: "). Igual ao normTitle de docs/app.js."""
    return re.sub(r"[\W_]+", "", strip(title)[:50].lower())


DUR_TOL = 15  # segundos de diferença aceitos entre a duração no YouTube e na Bilibili
_MATCH_NO = re.compile(r"\b(?:J|JOGO|GAME|PARTIDA)\s?(\d{1,2})\b", re.I)


def match_no(title: str) -> int | None:
    """Número da partida na série ("... J2 | ..." -> 2). Igual ao matchNo de docs/prefixos.js."""
    m = _MATCH_NO.search(title or "")
    return int(m.group(1)) if m else None


def other_match(title_a: str, dur_a, title_b: str, dur_b) -> bool:
    """É outra partida, apesar do título parecido? (duração diferente ou outro número J1/J2/J3)"""
    if dur_a and dur_b and abs(int(dur_a) - int(dur_b)) > DUR_TOL:
        return True
    a, b = match_no(title_a), match_no(title_b)
    return a is not None and b is not None and a != b


_DANGLING = re.compile(r"(?:\s+(?:de|da|do|das|dos|na|no|nas|nos|e|em|com|por|pra|para|contra|a|o|vs\.?)|[\s|｜,;:–-]+)$", re.I)


def _drop_dangling(t: str) -> str:
    while True:
        new = _DANGLING.sub("", t)
        if new == t:
            return t
        t = new


def fit_title(title: str, limit: int = 80) -> str:
    """Encurta pelo fim (torneio, "replay PT-BR"...), palavra por palavra, sem perder o J1/J2/J3.

    Igual ao fitTitle de docs/prefixos.js."""
    full = (title or "").strip()
    if len(full) <= limit:
        return full
    m = _MATCH_NO.search(full)
    no = m.group(0) if m else ""
    body = re.sub(r"\s{2,}", " ", full[:m.start()] + full[m.end():]).strip() if m else full
    room = limit - (len(no) + 1 if no else 0)
    words = body.split(" ")
    kept = body
    while len(words) > 1 and len(kept) > room:
        w = words.pop()
        if re.fullmatch(r"#?\d{1,3}", w) and len(words) > 1:
            words.pop()  # "Season 10", "Qualifier 3": o número sai com a palavra dele
        kept = _drop_dangling(" ".join(words))
    kept = kept[:room]
    return f"{kept} {no}" if no else kept
