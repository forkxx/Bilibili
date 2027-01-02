"""Lê o canal do YouTube sem chave de API: o que as abas e os feeds públicos entregam.

- tab(): as abas Vídeos, Lives e Shorts inteiras, com views, duração e idade. (O yt-dlp não lê as views
  da aba Shorts: vinham todas 0. E ele traz os títulos traduzidos para o inglês.)
- feeds(): os 15 vídeos, 15 lives e 15 Shorts mais novos, com data e views exatas.
- channel_total(): views somadas do canal inteiro, exatas.
Nas abas o YouTube arredonda a partir de mil ("1,8 mil"): esses números são aproximados, sempre para baixo.
Só biblioteca padrão.
"""
from __future__ import annotations

import json
import re
import urllib.request
import xml.etree.ElementTree as ET

UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36"
MULT = {"k": 1e3, "thousand": 1e3, "mil": 1e3, "milhão": 1e6, "milhões": 1e6, "m": 1e6, "million": 1e6, "mi": 1e6, "b": 1e9}


def _get(url: str, body: dict | None = None) -> str:
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None, headers={
        "User-Agent": UA, "Accept-Language": "pt-BR,pt;q=0.9", "Cookie": "SOCS=CAI",
        **({"Content-Type": "application/json"} if body else {})})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read().decode("utf-8", "replace")


def parse_count(text: str) -> int | None:
    """"1,3 mil visualizações", "1.234 visualizações", "1.3K views", "Nenhuma visualização" → número.

    None quando não há número nenhum."""
    t = (text or "").replace("\xa0", " ").strip().lower()
    if t.startswith(("no ", "nenhuma ")):
        return 0
    m = re.match(r"(\d[\d.,]*)\s*(thousand|million|milhões|milhão|mil|mi|[kmb])?\b", t)
    if not m:
        return None
    n, unit = m.groups()
    if unit:
        return int(round(float(n.replace(",", ".")) * MULT[unit]))
    return int(re.sub(r"\D", "", n))


AGE = [("minuto|minute", 60), ("hora|hour", 3600), ("dia|day", 86400), ("semana|week", 7 * 86400),
       ("mês|mes|month", 30.4 * 86400), ("ano|year", 365.25 * 86400)]


def parse_age(text: str) -> float | None:
    """"há 2 semanas", "Transmitido há 4 dias" → segundos (aproximado: o YouTube só dá a unidade maior)."""
    for name, sec in AGE:
        m = re.search(rf"(\d+)\s*(?:{name})", (text or "").lower())
        if m:
            return int(m.group(1)) * sec
    return None


def parse_clock(text: str) -> int:
    return sum(int(x) * 60 ** i for i, x in enumerate(reversed(text.split(":"))))


def _walk(o, key: str):
    if isinstance(o, dict):
        for k, v in o.items():
            if k == key:
                yield v
            else:
                yield from _walk(v, key)
    elif isinstance(o, list):
        for v in o:
            yield from _walk(v, key)


def _rows(data) -> list[dict]:
    """Os vídeos de uma página da aba (Vídeos e Lives usam um formato; Shorts, outro)."""
    out = []
    for s in _walk(data, "shortsLockupViewModel"):
        vid = next(_walk(s, "videoId"), None) or str(s.get("entityId", "")).replace("shorts-shelf-item-", "")
        meta = s.get("overlayMetadata") or {}
        title = (meta.get("primaryText") or {}).get("content") or ""
        texts = [t for t in _walk({k: v for k, v in meta.items() if k != "primaryText"}, "content") if isinstance(t, str)]
        views = next((n for n in map(parse_count, texts) if n is not None), None)
        if views is None:  # "TÍTULO, 1,3 mil visualizações – ver o Short"
            views = parse_count(str(s.get("accessibilityText") or "")[len(title):].lstrip(" ,"))
        out.append({"id": vid, "title": title, "views": views, "duration": 0, "age": None})
    for s in _walk(data, "lockupViewModel"):
        meta = (s.get("metadata") or {}).get("lockupMetadataViewModel") or {}
        views = age = None
        for p in (p for ps in _walk(meta.get("metadata"), "metadataParts") for p in ps):
            label = p.get("accessibilityLabel") or (p.get("text") or {}).get("content") or ""
            if re.search(r"view|visualiza", label, re.I):
                views = parse_count(label)
            elif age is None:
                age = parse_age(label)
        clock = next((t for t in _walk(s.get("contentImage"), "text") if isinstance(t, str) and re.fullmatch(r"\d+(:\d\d)+", t)), "0")
        out.append({"id": s.get("contentId") or "", "title": (meta.get("title") or {}).get("content") or "",
                    "views": views, "duration": parse_clock(clock), "age": age})
    return [v for v in out if re.fullmatch(r"[\w-]{11}", v["id"] or "")]


def _next_token(data) -> str | None:
    for c in _walk(data, "continuationItemRenderer"):
        for cmd in _walk(c, "continuationCommand"):
            if cmd.get("token"):
                return cmd["token"]
    return None


def tab(cid: str, name: str, limit: int = 20000) -> list[dict]:
    """[{id, title, views, duration, age}] da aba "videos", "streams" ou "shorts", do mais novo para o mais antigo."""
    html = _get(f"https://www.youtube.com/channel/{cid}/{name}")
    m = re.search(r"var ytInitialData = (\{.*?\});</script>", html, re.S)
    ver = re.search(r'"INNERTUBE_CLIENT_VERSION":"([^"]+)"', html)
    if not m:
        raise RuntimeError(f"a aba {name} do canal não abriu")
    data = json.loads(m.group(1))
    out, seen, token = [], set(), None
    while True:
        new = [s for s in _rows(data) if s["id"] not in seen]
        seen.update(s["id"] for s in new)
        out += new
        token = _next_token(data)
        if not token or not new or len(out) >= limit:
            return out
        data = json.loads(_get("https://www.youtube.com/youtubei/v1/browse?prettyPrint=false", {
            "context": {"client": {"clientName": "WEB", "clientVersion": ver.group(1) if ver else "2.20261222.00.00", "hl": "pt", "gl": "BR"}},
            "continuation": token}))


def feeds(cid: str) -> dict[str, dict]:
    """{id: {title, published, views, kind}} dos mais novos de cada tipo, com números exatos."""
    ns = {"a": "http://www.w3.org/2005/Atom", "yt": "http://www.youtube.com/xml/schemas/2015", "m": "http://search.yahoo.com/mrss/"}
    out = {}
    for prefix, kind in (("UULF", "video"), ("UULV", "live"), ("UUSH", "short")):
        try:
            root = ET.fromstring(_get(f"https://www.youtube.com/feeds/videos.xml?playlist_id={prefix}{cid[2:]}"))
        except Exception as e:  # noqa: BLE001  (sem o feed, ficam os números da aba)
            print(f"[canal] feed {kind}: {e}", flush=True)
            continue
        for e in root.findall("a:entry", ns):
            st = e.find(".//m:statistics", ns)
            out[e.findtext("yt:videoId", "", ns)] = {
                "title": e.findtext("a:title", "", ns), "published": e.findtext("a:published", "", ns), "kind": kind,
                "views": int(st.get("views")) if st is not None and st.get("views") else None}
    return out


def channel_total(cid: str) -> int | None:
    m = re.search(r'"viewCountText":"([\d.,]+)', _get(f"https://www.youtube.com/channel/{cid}/about"))
    return int(re.sub(r"\D", "", m.group(1))) if m else None
