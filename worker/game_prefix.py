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
