"""Quem puxa views no canal: tira jogadores, raças, torneio e formato do título de cada vídeo e compara as medianas.

Os títulos do canal seguem "JOGO: [GANCHO!] Nome (Raça) vs. Nome (Raça) | Torneio". Usado pelo worker/canal.py.
Só biblioteca padrão.
"""
from __future__ import annotations

import re
from collections import Counter, defaultdict
from statistics import median

ME = {"forkxx", "fork"}
# "BRASIL VS CHINA", "Orcs vs. Humanos": confronto de países ou de raças, não de jogadores
NOT_PLAYER = re.compile(r"(?:brasil|brazil|china|fran[çc]a|m[ée]xico|peru|r[úu]ssia|alemanha|coreia|ucr[âa]nia|argentina|chile|eua|usa|canad[áa]|"
                        r"europa|[áa]sia|am[ée]ricas?|mundo|world|todos|gringos?|ia|ai|pc|boss|n[óo]s|eu|elfos?|night el(?:f|ves)|elves|humanos?|humans?|"
                        r"mortos?-vivos?|undeads?|orcs?|aleat[óo]rios?|random)", re.I)
VS = re.compile(r"\s+(?:vs?\.?|versus|x)\s+", re.I)
RACES = [("Elfos Noturnos", r"elfos?|night el(?:f|ves)|elves|elf|ne"), ("Humanos", r"humanos?|humans?|hu"),
         ("Mortos-Vivos", r"mortos?-vivos?|undeads?|ud"), ("Orcs", r"orcs?"), ("Aleatório", r"aleat[óo]rios?|random")]
RACES = [(n, re.compile(rf"(?:{p})", re.I)) for n, p in RACES]
# O que não é nome de torneio depois da barra ("| História em português PT-BR", "| Ranked 1v1 AOM remake")
NOT_EVENT = re.compile(r"portugu[eê]s|pt-?br|replay|gameplay|ranked|hist[óo]ria|remaster|in english|novidades|curiosidades", re.I)
GAME_TAG = re.compile(r"^(?:\s*(?:1v1|2v2|3v3|4v4|wc3|wc2|wc|aom|aoe ?[234]?(?::de)?|age ?(?:iv|ii|iii|[234])?|sc2|final(?: d[oae])?)\b[\s:,-]*)+", re.I)
# A partir daqui é fase, edição ou jogo da série, não o nome do torneio
STAGE = re.compile(r"\s*(?:[#,]|\b(?:j\d+|jogo \d+|s\d+|season\b.*|temporada\b.*|20\d\d\b.*|playoffs?|(?:open |closed )?qualifiers?|finals?|final|semi-?finals?|"
                   r"quartas|oitavas|grande final|groups?|grupos?|fase de|main event|winners?|losers?|lowers?|uppers?|brackets?|round|rodada|"
                   r"dia \d|day \d|ro\d+|[áa]sia|europa|europe|am[ée]ricas?|ladder|showmatch|top \d+|\d+)\b).*$", re.I)
ALIAS = {"aow": "Ancient of Wonders", "b2w weekly": "Back2Warcraft Weekly", "w3c": "W3Champions"}


FEW = 5  # com menos vídeos que isso a mediana diz pouco: esses vão para o fim da lista


def body(title: str) -> str:
    """Título sem o prefixo do jogo ("WARCRAFT 3 REFORGED: ")."""
    m = re.match(r"^[^:|]{3,40}:\s+", title)
    return title[m.end():] if m and m.group(0)[0].isupper() else title


def _name(s: str) -> str:
    s = re.sub(r"[\[【][^\]】]*[\]】]", "", s)
    s = re.sub(r"\(.*$", "", s)
    return s.strip(" .,;:!?-–'\"“”*🔥").strip()


def _ok(n: str) -> bool:
    return 2 <= len(n) <= 20 and len(n.split()) <= 3 and not re.fullmatch(r"[\d\W]+", n) and not NOT_PLAYER.fullmatch(n)


def _sides(title: str) -> list[tuple[str, str]]:
    """[(lado esquerdo, lado direito)] crus, com o que houver de texto em volta."""
    out = []
    for part in re.split(r"\s*\|\s*", body(title)):
        p = VS.split(part)
        if len(p) == 2:
            left = re.split(r"[!?:]+\s*|,\s+(?=[A-ZÀ-Ý])|\s[-–]\s", p[0].strip())
            left = [x for x in left if x.strip()] or [""]
            # A vírgula também separa o time: "Forkxx, PaTo e THIAGO (Orcs)"
            right = re.split(r"[!?]|\s[-–]\s", p[1].strip())[0]
            out.append((left[-1], right))
    return out


def _people(side: str) -> list[str]:
    side = re.sub(r"\([^)]*\)?", "", side)
    return [n for n in (_name(x) for x in re.split(r"\s+(?:e|&|and|\+)\s+|,\s*|\s*/\s*", side)) if n]


def known_players(titles: list[str]) -> dict[str, str]:
    """{chave: grafia mais comum} dos nomes que aparecem em confrontos limpos ("Nome (Raça) vs. Nome (Raça)")."""
    spell: dict[str, Counter] = defaultdict(Counter)
    for t in titles:
        for a, b in _sides(t):
            clean = "(" in a and "(" in b
            for n in _people(a) + _people(b):
                if _ok(n) and (clean or len(n.split()) == 1):
                    spell[n.casefold()][n] += 2 if clean else 1
    # PaTo ganha de PATO: títulos em maiúsculas não definem a grafia, a menos que só exista ela
    return {k: max(c.items(), key=lambda x: (not (x[0].isupper() and len(c) > 1), x[1]))[0] for k, c in spell.items()}


def players(title: str, known: dict[str, str]) -> set[str]:
    out = set()
    for a, b in _sides(title):
        for i, side in enumerate((a, b)):
            for n in _people(side):
                k = n.casefold()
                if k not in known:  # "STARBUCK WAS ABSOLUTELY INSANE", "QUALIFIER PATO": fica a ponta que é um nome
                    w = k.split()
                    opts = [" ".join(w[:j]) for j in range(len(w) - 1, 0, -1)] if i else [" ".join(w[j:]) for j in range(1, len(w))]
                    k = next((o.strip(" .,!") for o in opts if o.strip(" .,!") in known), None)
                if k and k not in ME:
                    out.add(known[k])
    return out


def races(title: str) -> set[str]:
    """Raças do Warcraft 3 entre parênteses."""
    if not re.search(r"warcraft 3|wc3|world championship", title, re.I):
        return set()
    return {n for m in re.findall(r"\(([^)]+)\)", title) for p in re.split(r"[/,]| e ", m) for n, r in RACES if r.fullmatch(p.strip())}


def event(title: str) -> str | None:
    parts = re.split(r"\s*\|\s*", title)
    if len(parts) < 2 or NOT_EVENT.search(parts[-1]) or not VS.search(title):
        return None
    if VS.search(parts[-1]):  # "WARCRAFT 3 WORLD CHAMPIONSHIP - CLOSED QUALIFIER | FOGGY VS LEON"
        m = re.search(r"world championship", parts[0], re.I)
        return "Mundial de Warcraft 3" if m else None
    name = STAGE.sub("", GAME_TAG.sub("", parts[-1])).strip(" -–:.,")
    name = re.sub(r"\s+[1-4]v[1-4]$", "", name)
    name = ALIAS.get(name.casefold(), name)
    return name if len(name) >= 3 else None


def forms(title: str) -> dict[str, bool]:
    b = body(title)
    sides = _sides(title)
    hook = bool(re.match(r"^[^a-z|]{8,}[!?]", re.sub(r"\([^)]*\)", "", b)))
    return {
        "Gancho em maiúsculas antes do resto": hook,
        "Pergunta no título": "?" in title,
        "Confronto com nomes (A vs. B)": bool(sides),
        "Ranked ou gameplay seu": bool(re.search(r"ranked|gameplay", title, re.I)) and not sides,
        "2v2 ou mais": bool(re.search(r"\b([2-6])v\1\b", title, re.I)),
        "Cita o Brasil": bool(re.search(r"\bbrasil|brasileir", title, re.I)),
        "Final ou semifinal": bool(re.search(r"\b(semi)?-?finals?\b", title, re.I)),
        "Título em inglês": bool(re.search(r"\b(the|was|what|are|is|in english|happened|this)\b", title, re.I)),
    }


def rank(videos: list[dict], min_n: int, keep: int = 40) -> dict:
    """videos = [{id, t, v}]. Devolve {typical, n, players, events, races, forms}, cada lista da maior mediana à menor (com poucos vídeos, no fim)."""
    known = known_players([v["t"] for v in videos])
    views = [v["v"] for v in videos]
    groups: dict[str, dict[str, list[dict]]] = {k: defaultdict(list) for k in ("players", "events", "races")}
    spell: dict[str, Counter] = defaultdict(Counter)
    for v in videos:
        for p in players(v["t"], known):
            groups["players"][p.casefold()].append(v)
            spell[p.casefold()][p] += 1
        for r in races(v["t"]):
            groups["races"][r].append(v)
        e = event(v["t"])
        if e:
            groups["events"][e.casefold()].append(v)
            spell[e.casefold()][e] += 1

    def row(k, vs):
        best = sorted(vs, key=lambda x: -x["v"])[:3]
        name = max(spell[k].items(), key=lambda x: (not x[0].isupper(), x[1]))[0] if k in spell else k
        return {"name": name, "n": len(vs), "med": int(median(x["v"] for x in vs)), "top": [[x["id"], x["t"], x["v"]] for x in best]}

    out = {"typical": int(median(views)) if views else 0, "n": len(videos)}
    for g, d in groups.items():
        out[g] = sorted((row(k, vs) for k, vs in d.items() if len(vs) >= min_n), key=lambda r: (r["n"] < FEW, -r["med"], -r["n"]))[:keep]
    tags = [(v, forms(v["t"])) for v in videos]
    out["forms"] = []
    for name in (tags[0][1] if tags else {}):
        yes = [v["v"] for v, f in tags if f[name]]
        no = [v["v"] for v, f in tags if not f[name]]
        if len(yes) >= min_n and len(no) >= min_n:
            out["forms"].append({"name": name, "n": len(yes), "med": int(median(yes)), "other": int(median(no))})
    out["forms"].sort(key=lambda r: -(r["med"] / max(1, r["other"])))
    return out
