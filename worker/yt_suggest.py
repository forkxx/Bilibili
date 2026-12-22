"""Sugestões de vídeos do seu canal do YouTube para mandar para a Bilibili (seção da tela inicial).

Grava data/suggestions.json. Roda pelo workflow .github/workflows/sugestoes.yml (uma vez por dia e
pelo botão "Atualizar" da seção no site).

1. Lista o catálogo inteiro do canal (sem Shorts nem VODs de live):
   - com YOUTUBE_API_KEY: Data API (playlist de uploads + estatísticas de cada vídeo, barato na cota);
   - sem ela: yt-dlp na aba "Vídeos" do canal (views e duração) e na página de cada candidato (curtidas,
     comentários e data).
2. Tira o que já está na fila da Vitrine ou na conta da Bilibili (data/bilibili.json).
3. Dá uma nota de 0 a 100 a cada vídeo (veja score()):
   - números do YouTube: views (posição no canal), views por dia, curtidas e comentários por view;
   - encaixe na Bilibili: jogo (média de views na sua Bilibili dos vídeos já enviados desse jogo + o
     quanto o jogo é popular por lá), formato (partida de campeonato x gameplay/ranked, também pela
     média da sua Bilibili) e jogadores conhecidos do público chinês;
   - duração (a Bilibili favorece vídeos de ~8 a 40 min).
4. Conta quanto texto tem na thumb (OCR com RapidOCR: área das caixas de texto detectadas / área da
   imagem). Thumb "limpa" = até CLEAN_MAX_PCT % de área com texto e até CLEAN_MAX_CHARS letras.

Formato:
  {
    "checked_at": "...", "channel_id": "UC...", "channel": "...", "source": "api" | "yt-dlp",
    "catalog": 312, "clean_max_pct": 5.0,
    "videos": [{"id": "...", "title": "...", "published": "...", "duration": 1250, "views": 1334,
                "likes": 45, "comments": 4, "score": 78, "game": "Warcraft 3",
                "reasons": ["..."], "parts": {"views": 0.9, ...},
                "thumb": {"text_pct": 1.2, "chars": 5, "words": ["DARON"], "clean": true, "at": "..."}}]
  }
"""

from __future__ import annotations

import bisect
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

import game_prefix

ROOT = Path(__file__).resolve().parent.parent
DATA_REL = "data/suggestions.json"
DATA_PATH = ROOT / DATA_REL
# Dados que só a análise usa (partes da nota, leituras guardadas): num arquivo separado, para o site baixar menos
EXTRA_REL = "data/suggestions-analysis.json"
EXTRA_PATH = ROOT / EXTRA_REL
EXTRA_KEYS = ("thumbs", "cache")
QUEUE_PATH = ROOT / "queue" / "queue.json"
BILI_PATH = ROOT / "data" / "bilibili.json"
RECENT_PATH = ROOT / "data" / "youtube.json"
STATS_PATH = ROOT / "stats" / "stats.json"
HIDDEN_PATH = ROOT / "data" / "suggestions-hidden.json"  # tirados da lista no site: nunca voltam
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"

KEEP = int(os.environ.get("SUGGEST_KEEP", "150"))  # candidatos gravados (o site mostra os 50 melhores)
GAME_KEEP = int(os.environ.get("SUGGEST_GAME_KEEP", "50"))  # melhores de cada jogo gravados (filtro por jogo do site)
CLEAN_MIN = int(os.environ.get("SUGGEST_CLEAN_MIN", "60"))  # thumbs limpas que o filtro do site deve ter
CLEAN_SCAN = int(os.environ.get("SUGGEST_CLEAN_SCAN", "800"))  # thumbs a mais lidas para achar as limpas
DETAIL_MAX = int(os.environ.get("SUGGEST_DETAIL_MAX", "150"))  # sem API: páginas de vídeo lidas no yt-dlp
DETAIL_DAYS = 7  # curtidas/comentários lidos na página do vídeo valem por esse tempo
OCR_DAYS = 30  # thumb conferida de novo depois disso (pode ter mudado)
CLEAN_MAX_PCT = float(os.environ.get("SUGGEST_CLEAN_PCT", "5"))
CLEAN_MAX_CHARS = int(os.environ.get("SUGGEST_CLEAN_CHARS", "12"))
SHORT_SEC = 180

UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36"}
YT_RE = re.compile(r"(?:youtu\.be/|youtube\.com/(?:watch\?(?:[^\s]*&)?v=|shorts/|live/|embed/))([\w-]{11})")

# Jogos: (nome, padrão no título, quanto o jogo é popular na Bilibili de 0 a 1)
GAMES = [
    ("Warcraft 3", re.compile(r"warcraft\s*(3|iii)|\bwc3\b|reforged|魔兽争霸", re.I), 1.0),
    ("StarCraft", re.compile(r"starcraft|\bsc2\b|\bscbw\b|星际争霸", re.I), 0.95),
    ("Age of Empires 2", re.compile(r"age of empires\s*(2|ii)|\baoe\s*2\b|\baoe2\b|帝国时代2", re.I), 0.8),
    ("Age of Empires 4", re.compile(r"age of empires\s*(4|iv)|\baoe\s*4\b|帝国时代4", re.I), 0.7),
    ("Age of Mythology", re.compile(r"age of mythology|\baom\b|神话时代", re.I), 0.6),
    ("Age of Empires 3", re.compile(r"age of empires\s*(3|iii)|\baoe\s*3\b|帝国时代3", re.I), 0.5),
    ("Battle for Middle-earth", re.compile(r"middle[\s-]*earth|\bbfme|中土之战", re.I), 0.4),
]
OTHER_GAME = ("Outros", None, 0.3)

# Jogadores conhecidos do público chinês da Bilibili (pros chineses e coreanos e nomes muito populares)
PROS = ["Infi", "TH000", "Fly100%", "Fly", "Lyn", "Moon", "Sky", "Ted", "Colorful", "Happy", "Hawk", "XiaoKaiGe",
        "Sok", "Remind", "Lawliet", "Foggy", "Grubby", "Cash", "Life", "Chaemiko",
        "Yo", "Lyx", "Vinchester", "Liereyy", "Hera", "TheViper", "Viper", "Slam", "Wenzhi", "Kaiser"]
PRO_RE = [(p, re.compile(r"(?<![\w%])" + re.escape(p) + r"(?![\w%])", re.I)) for p in PROS]

WEIGHTS = {"views": 0.20, "momentum": 0.10, "engagement": 0.20, "fit": 0.35, "duration": 0.15}


def log(*a):
    print(*a, flush=True)


def now() -> datetime:
    return datetime.now(timezone.utc)


def parse_dt(value) -> datetime | None:
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def norm_title(t: str) -> str:
    """Igual ao bili_list.norm_title: sem o prefixo do jogo (antigo ou 【】), espaços, pontuação e maiúsculas."""
    return game_prefix.match_key(t)


def get(url: str, timeout: int = 30) -> bytes:
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        return r.read()


def get_json(url: str, params: dict) -> dict:
    from urllib.parse import urlencode

    return json.loads(get(url + "?" + urlencode(params)))


# ---------------------------------------------------------------- catálogo

def channel_id() -> str:
    env = (os.environ.get("YOUTUBE_CHANNEL_ID") or "").strip()
    m = re.search(r"UC[\w-]{22}", env)
    if m:
        return m.group(0)
    return read_json(RECENT_PATH).get("channel_id") or read_json(DATA_PATH).get("channel_id") or ""


def iso_dur(s: str) -> int:
    m = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", s or "")
    if not m:
        return 0
    d, h, mi, se = (int(x or 0) for x in m.groups())
    return d * 86400 + h * 3600 + mi * 60 + se


def api_playlist(key: str, pid: str) -> list[str] | None:
    ids, token = [], ""
    while True:
        params = {"part": "contentDetails", "playlistId": pid, "maxResults": 50, "key": key}
        if token:
            params["pageToken"] = token
        try:
            d = get_json("https://www.googleapis.com/youtube/v3/playlistItems", params)
        except Exception as e:  # noqa: BLE001  (404 = o canal não tem essa playlist automática)
            log(f"[sugestões] playlist {pid}: {e}")
            return ids or None
        ids += [i["contentDetails"]["videoId"] for i in d.get("items") or []]
        token = d.get("nextPageToken")
        if not token:
            return ids


def catalog_api(key: str, cid: str) -> tuple[str, list[dict]]:
    tail = cid[2:]
    uploads = api_playlist(key, "UU" + tail)
    if not uploads:
        raise RuntimeError("a Data API não listou os uploads do canal")
    shorts = set(api_playlist(key, "UUSH" + tail) or [])
    lives = set(api_playlist(key, "UULV" + tail) or [])
    name, out = "", []
    for i in range(0, len(uploads), 50):
        d = get_json("https://www.googleapis.com/youtube/v3/videos", {
            "part": "snippet,statistics,contentDetails,liveStreamingDetails",
            "id": ",".join(uploads[i:i + 50]), "key": key})
        for v in d.get("items") or []:
            sn, st = v.get("snippet") or {}, v.get("statistics") or {}
            name = name or sn.get("channelTitle", "")
            dur = iso_dur((v.get("contentDetails") or {}).get("duration"))
            out.append({
                "id": v["id"], "title": sn.get("title", ""), "published": sn.get("publishedAt", ""),
                "duration": dur, "views": int(st.get("viewCount", 0)),
                "likes": int(st["likeCount"]) if "likeCount" in st else None,
                "comments": int(st["commentCount"]) if "commentCount" in st else None,
                "short": v["id"] in shorts or (not shorts and 0 < dur <= 60),
                "live": v["id"] in lives or "liveStreamingDetails" in v or sn.get("liveBroadcastContent") not in (None, "none"),
            })
    return name, out


def ydl_opts() -> dict:
    opts: dict = {"quiet": True, "no_warnings": True, "skip_download": True, "retries": 5}
    from ytcookies import to_netscape

    cookies = os.environ.get("YOUTUBE_COOKIES", "").strip()
    if cookies:
        p = Path(tempfile.mkdtemp(prefix="suggest-")) / "yt-cookies.txt"
        p.write_text(to_netscape(cookies), "utf-8")
        opts["cookiefile"] = str(p)
    proxy = os.environ.get("YTDLP_PROXY", "").strip()
    if proxy:
        opts["proxy"] = proxy
    return opts


def catalog_ytdlp(cid: str) -> tuple[str, list[dict]]:
    """Aba "Vídeos" do canal (já sem Shorts e lives, que ficam em abas próprias)."""
    import yt_dlp

    with yt_dlp.YoutubeDL({**ydl_opts(), "extract_flat": "in_playlist"}) as ydl:
        info = ydl.extract_info(f"https://www.youtube.com/channel/{cid}/videos", download=False)
    name = info.get("channel") or info.get("uploader") or ""
    out = []
    for e in info.get("entries") or []:
        if not e or not e.get("id"):
            continue
        out.append({"id": e["id"], "title": e.get("title") or "", "duration": int(e.get("duration") or 0),
                    "views": int(e.get("view_count") or 0), "likes": None, "comments": None,
                    "published": datetime.fromtimestamp(e["timestamp"], timezone.utc).isoformat() if e.get("timestamp") else "",
                    "short": False, "live": e.get("live_status") in ("was_live", "is_live", "post_live")})
    return name, out


def details_ytdlp(videos: list[dict], cache: dict) -> None:
    """Curtidas, comentários e data pela página de cada vídeo (só os candidatos mais promissores).

    `cache` ({id: {...}}) guarda o que já foi lido; vale por DETAIL_DAYS dias e é atualizado aqui."""
    import yt_dlp

    fresh = now() - timedelta(days=DETAIL_DAYS)
    opts = ydl_opts()
    fails = 0
    for v in videos:
        p = cache.get(v["id"])
        if p and (parse_dt(p.get("at")) or fresh) > fresh:
            v.update({k: p.get(k) for k in ("likes", "comments", "published", "duration") if p.get(k) is not None})
            v["live"] = v["live"] or bool(p.get("live"))
            continue
        if fails >= 8:
            continue  # o YouTube está recusando: segue com o que tem (e com o que está guardado)
        try:
            with yt_dlp.YoutubeDL(opts) as ydl:
                info = ydl.extract_info(f"https://www.youtube.com/watch?v={v['id']}", download=False)
        except Exception as e:  # noqa: BLE001
            fails += 1
            log(f"[sugestões] {v['id']}: {e}")
            continue
        up = info.get("upload_date") or ""
        v.update(likes=info.get("like_count"), comments=info.get("comment_count"),
                 views=info.get("view_count") or v["views"], duration=info.get("duration") or v["duration"],
                 live=v["live"] or info.get("live_status") in ("was_live", "post_live") or bool(info.get("was_live")),
                 detail_at=now().replace(microsecond=0).isoformat())
        if info.get("timestamp"):
            v["published"] = datetime.fromtimestamp(info["timestamp"], timezone.utc).isoformat()
        elif len(up) == 8:
            v["published"] = f"{up[:4]}-{up[4:6]}-{up[6:]}T12:00:00+00:00"
        cache[v["id"]] = {"likes": v["likes"], "comments": v["comments"], "published": v.get("published") or "",
                          "duration": v["duration"], "live": bool(v["live"]), "at": v["detail_at"]}
        time.sleep(0.5)


# ---------------------------------------------------------------- já enviados

HIDDEN: set[str] = set()


def load_hidden() -> None:
    HIDDEN.update(h.get("id") for h in read_json(HIDDEN_PATH).get("hidden") or [] if h.get("id"))


def core_key(title: str) -> str:
    """Título reduzido ao essencial, para reconhecer na Bilibili um vídeo enviado com o título encurtado:
    sem "REFORGED"/"RETOLD" e sem o que vem depois do "|" (nome completo do campeonato, temporada, fase).
    Ex.: "WARCRAFT 3 REFORGED: Foggy (Elfos) vs. Hawk (Humanos) | W3Champions Season 10 J1" e
    "WARCRAFT 3: Foggy (Elfos) vs. Hawk (Humanos) | W3Champions" dão a mesma chave."""
    t = re.sub(r"\b(reforged|retold|definitive edition)\b", " ", game_prefix.strip(title).split("|")[0], flags=re.I)
    return re.sub(r"[\W_]+", "", t.lower())


def suffix_key(title: str) -> str:
    """O que vem depois do "|" (campeonato), normalizado."""
    return re.sub(r"[\W_]+", "", title.split("|", 1)[1].lower()) if "|" in (title or "") else ""


# Palavras que não ajudam a dizer se dois títulos são do mesmo vídeo (jogo, formato, artigos)
TOKEN_STOP = {"warcraft", "3", "iii", "reforged", "wc3", "ranked", "gameplay", "1v1", "2v2", "age", "of",
              "mythology", "retold", "aom", "replay", "replays", "empires", "2", "aoe2", "remastered", "bfme2",
              "o", "a", "e", "de", "do", "da", "na", "no", "the", "vs"}


def title_tokens(title: str) -> frozenset:
    import unicodedata

    t = unicodedata.normalize("NFKD", (title or "").lower())
    t = re.sub(r"(.)\1{2,}", r"\1", "".join(c for c in t if not unicodedata.combining(c)))  # INFERNOOOO
    return frozenset(w for w in re.findall(r"[a-z0-9%]+", t) if w not in TOKEN_STOP)


def same_video(title: str, dur: int, bili: list) -> bool:
    """Enviado por fora com o título reescrito ("PISTOLOU CONTRA OS ELFOS" -> "MANDOU RAGE CONTRA OS
    ELFOS"): a Bilibili guarda a duração com ~1 s de diferença, então duração igual (±3 s) + algumas
    palavras em comum bastam."""
    if not dur:
        return False
    mine = title_tokens(title)
    for bdur, btoks in bili:
        if abs(bdur - dur) <= 3 and mine and btoks and len(mine & btoks) / min(len(mine), len(btoks)) >= 0.3:
            return True
    return False


DUR_TOL = 15  # segundos de diferença aceitos entre a duração no YouTube e na Bilibili


def known_on_bilibili() -> tuple[set[str], dict[str, list], dict[str, list]]:
    """IDs do YouTube, títulos normalizados e chaves de título (com a duração na Bilibili, se conhecida)
    que já estão na fila ou na conta da Bilibili."""
    ids: set[str] = set()
    titles: dict[str, list] = {}  # título normalizado -> durações na Bilibili (None se desconhecida)
    cores: dict[str, list] = {}
    by_dur: list = []
    for it in read_json(QUEUE_PATH).get("items") or []:
        vid = (it.get("yt") or {}).get("id") or next(iter(YT_RE.findall(it.get("url") or "")), None)
        if vid:
            ids.add(vid)
    for b in read_json(BILI_PATH).get("videos") or []:
        ids.update(b.get("yt") or [])
        t = norm_title(b.get("title") or "")  # não usa "n": pode ter sido gravado com a regra antiga
        if t:
            for key in {t, t.replace("reforged", "")}:
                titles.setdefault(key, []).append(b.get("duration"))
        k = core_key(b.get("title") or "")
        if len(k) >= 12:  # chave curta demais ("WARCRAFT 3:") reconheceria vídeos que não são o mesmo
            cores.setdefault(k, []).append((b.get("duration"), suffix_key(b.get("title") or "")))
        if b.get("duration"):
            by_dur.append((int(b["duration"]), title_tokens(b.get("title") or "")))
    cores[""] = by_dur  # (chave vazia nunca é de título: guarda a lista por duração)
    return ids, titles, cores


def dur_ok(bili_dur, yt_dur) -> bool:
    """Mesma duração (ou alguma delas desconhecida). Partidas da mesma série (J1, J2...) têm o mesmo
    título encurtado na Bilibili e só se distinguem pela duração."""
    return not bili_dur or not yt_dur or abs(int(bili_dur) - int(yt_dur)) <= DUR_TOL


def is_known(v: dict, ids: set[str], titles: dict[str, list], cores: dict[str, list] | None = None) -> bool:
    if v["id"] in ids or v["id"] in HIDDEN:
        return True
    t = norm_title(v["title"])
    if t and any(dur_ok(d, v.get("duration")) for d in titles.get(t, []) + titles.get(t.replace("reforged", ""), [])):
        return True
    if same_video(v["title"], v.get("duration") or 0, (cores or {}).get("") or []):
        return True
    # Título encurtado na Bilibili: mesma chave e, quando a Bilibili informa a duração, a mesma duração
    # (o campeonato encurtado na Bilibili tem que estar dentro do campeonato do YouTube)
    suffix = suffix_key(v["title"])
    for dur, suf in (cores or {}).get(core_key(v["title"])) or []:
        if suf and suf not in suffix:
            continue
        if dur is None or not v.get("duration") or abs(int(dur) - int(v["duration"])) <= DUR_TOL:
            return True
    return False


# ---------------------------------------------------------------- nota

def game_of(title: str) -> tuple[str, float]:
    for name, rx, prior in GAMES:
        if rx.search(title):
            return name, prior
    return OTHER_GAME[0], OTHER_GAME[2]


def format_of(title: str) -> str:
    return "partida" if re.search(r"\bvs\.?\s", title, re.I) else "gameplay"


def bili_history() -> dict:
    """Média de views na Bilibili dos vídeos já enviados, por jogo e por formato (suavizada)."""
    rows = []
    for x in (read_json(STATS_PATH).get("videos") or {}).values():
        b = (x.get("now") or {}).get("bilibili") or {}
        if b.get("views") is None:
            continue
        rows.append((x.get("title") or "", float(b["views"]), float(b.get("likes") or 0)))
    if not rows:
        return {"games": {}, "formats": {}, "mean": 0.0, "n": 0}
    mean = sum(r[1] for r in rows) / len(rows)

    def group(keyf):
        acc: dict[str, list[float]] = {}
        for t, views, _ in rows:
            acc.setdefault(keyf(t), []).append(views)
        m = 3  # suavização: poucos vídeos puxam para a média geral
        return {k: {"avg": (sum(v) + m * mean) / (len(v) + m), "raw": sum(v) / len(v), "n": len(v)} for k, v in acc.items()}

    return {"games": group(lambda t: game_of(t)[0]), "formats": group(format_of), "mean": mean, "n": len(rows)}


def duration_fit(sec: int) -> float:
    m = sec / 60
    if m <= 0:
        return 0.5
    if m < 3:
        return 0.3
    if m < 8:
        return 0.65
    if m <= 40:
        return 1.0
    if m <= 90:
        return 0.7
    if m <= 180:
        return 0.45
    return 0.25


def pct_rank(values: list[float]):
    s = sorted(values)
    n = len(s)

    def f(x: float) -> float:
        if n <= 1:
            return 0.5
        return bisect.bisect_right(s, x) / n
    return f


def fmt_n(n: float) -> str:
    n = float(n or 0)
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f} mi".replace(".", ",").replace(",0 ", " ")
    if n >= 1000:
        return f"{n / 1000:.1f} mil".replace(".", ",").replace(",0 ", " ")
    return str(int(n))


def score(videos: list[dict]) -> None:
    hist = bili_history()
    t0 = now()
    likes_tot = sum(v["likes"] or 0 for v in videos if v["likes"] is not None)
    views_tot = sum(v["views"] for v in videos if v["likes"] is not None) or 1
    com_tot = sum(v["comments"] or 0 for v in videos if v["comments"] is not None)
    com_views = sum(v["views"] for v in videos if v["comments"] is not None) or 1
    like_rate, com_rate = likes_tot / views_tot, com_tot / com_views
    prior = 300  # views "emprestadas" da média do canal: vídeo com poucas views não ganha por acaso

    for v in videos:
        pub = parse_dt(v.get("published"))
        age = max(7.0, (t0 - pub).total_seconds() / 86400) if pub else None
        v["_age"] = age or 0
        v["_vpd"] = v["views"] / age if age else None
        lr = ((v["likes"] or 0) + like_rate * prior) / (v["views"] + prior) if v["likes"] is not None else like_rate
        cr = ((v["comments"] or 0) + com_rate * prior) / (v["views"] + prior) if v["comments"] is not None else com_rate
        v["_eng"] = lr / (like_rate or 1) + 0.5 * cr / (com_rate or 1)
        v["_lr"] = (v["likes"] or 0) / v["views"] if v["views"] and v["likes"] is not None else None

    r_views = pct_rank([math.log1p(v["views"]) for v in videos])
    r_vpd = pct_rank([v["_vpd"] for v in videos if v["_vpd"] is not None])
    r_eng = pct_rank([v["_eng"] for v in videos])
    g_max = max([g["avg"] for g in hist["games"].values()] or [0]) or 1
    f_max = max([g["avg"] for g in hist["formats"].values()] or [0]) or 1

    for v in videos:
        title = v["title"]
        game, game_prior = game_of(title)
        g = hist["games"].get(game)
        game_obs = (g["avg"] if g else hist["mean"]) / g_max if hist["n"] else game_prior
        game_s = 0.5 * game_prior + 0.5 * game_obs
        fmt = format_of(title)
        f = hist["formats"].get(fmt)
        fmt_s = (f["avg"] if f else hist["mean"]) / f_max if hist["n"] else 0.6
        pros = [p for p, rx in PRO_RE if rx.search(title)]
        pros = [p for p in pros if not (p == "Fly" and "Fly100%" in pros) and not (p == "Viper" and "TheViper" in pros)]
        fit = 0.55 * game_s + 0.25 * fmt_s + 0.20 * (1.0 if pros else 0.0)
        parts = {
            "views": r_views(math.log1p(v["views"])), "momentum": r_vpd(v["_vpd"]) if v["_vpd"] is not None else 0.5, "engagement": r_eng(v["_eng"]),
            "fit": fit, "duration": duration_fit(v["duration"]),
        }
        v["parts"] = {k: round(x, 3) for k, x in parts.items()}
        v["score"] = round(100 * sum(WEIGHTS[k] * parts[k] for k in WEIGHTS))
        v["game"] = game

        # Motivos (do que mais pesou para o que menos pesou)
        why: list[tuple[float, str]] = []
        if parts["views"] >= 0.75:
            top = max(1, round(100 * (1 - parts["views"])))
            why.append((WEIGHTS["views"] * parts["views"], f"{fmt_n(v['views'])} views no YouTube (top {top}% do canal)"))
        if parts["engagement"] >= 0.7 and v["_lr"] is not None and v["_lr"] > like_rate:
            why.append((WEIGHTS["engagement"] * parts["engagement"],
                        f"{v['_lr'] * 100:.1f}% de curtidas por view, acima da média do canal ({like_rate * 100:.1f}%)".replace(".", ",")))
        if v["_vpd"] is None:
            pass
        elif parts["momentum"] >= 0.8 and v["_age"] > 14:
            why.append((WEIGHTS["momentum"] * parts["momentum"], f"ainda puxa views: ~{fmt_n(v['_vpd'])} por dia"))
        elif parts["momentum"] >= 0.85:
            why.append((WEIGHTS["momentum"] * parts["momentum"], f"começou forte: ~{fmt_n(v['_vpd'])} views por dia"))
        if g and g["n"] >= 2 and game_obs >= 0.6:
            why.append((0.35 * 0.4 * game_s, f"{game} rende bem na sua Bilibili (média de {g['raw']:.0f} views nos {g['n']} enviados)"))
        elif game_prior >= 0.8:
            why.append((0.35 * 0.55 * game_s * 0.8, f"{game} é um dos jogos de estratégia mais vistos na Bilibili"))
        if f and f["n"] >= 3 and fmt_s >= 0.95 and len(hist["formats"]) > 1:
            label = "Partidas de campeonato" if fmt == "partida" else "Vídeos de gameplay/ranked"
            why.append((0.35 * 0.25 * fmt_s, f"{label} são o formato que mais rende na sua Bilibili"))
        if pros:
            why.append((0.35 * 0.4 + 0.01, f"tem {', '.join(pros[:2])}, conhecido{'s' if len(pros) > 1 else ''} do público chinês"))
        if parts["duration"] >= 1.0:
            why.append((WEIGHTS["duration"] * 0.6, f"duração boa para a Bilibili ({round(v['duration'] / 60)} min)"))
        elif parts["duration"] <= 0.45:
            why.append((0.0, f"longo ({round(v['duration'] / 60)} min): na Bilibili rende mais cortado"))
        why.sort(key=lambda x: -x[0])
        v["reasons"] = [w for _, w in why[:3]] or ["boa combinação de números do YouTube e encaixe na Bilibili"]


# ---------------------------------------------------------------- texto na thumb

_OCR = None


def thumb_text(vid: str) -> dict | None:
    """Quanto da thumb (320x180) é texto. None se não deu para baixar ou ler."""
    global _OCR
    try:
        import numpy as np
        from PIL import Image
        import io

        if _OCR is None:
            from rapidocr_onnxruntime import RapidOCR

            _OCR = RapidOCR()
        raw = get(f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg", timeout=20)
        im = Image.open(io.BytesIO(raw)).convert("RGB").resize((320, 180))
        res, _ = _OCR(np.array(im))
    except Exception as e:  # noqa: BLE001
        log(f"[sugestões] thumb {vid}: {e}")
        return None
    area, chars, words = 0.0, 0, []
    for box, txt, conf in res or []:
        if float(conf) < 0.5 or not txt.strip():
            continue
        xs, ys = [p[0] for p in box], [p[1] for p in box]
        area += (max(xs) - min(xs)) * (max(ys) - min(ys))
        chars += len(re.sub(r"\s", "", txt))
        words.append(txt.strip())
    pct = round(100 * area / (320 * 180), 1)
    return {"text_pct": pct, "chars": chars, "words": words[:6],
            "clean": pct <= CLEAN_MAX_PCT and chars <= CLEAN_MAX_CHARS, "at": now().replace(microsecond=0).isoformat()}


def add_thumbs(videos: list[dict], old: dict) -> None:
    prev = {**(old.get("thumbs") or {}), **{v["id"]: v.get("thumb") for v in old.get("videos") or [] if v.get("thumb")}}
    limit = now() - timedelta(days=OCR_DAYS)
    for v in videos:
        p = prev.get(v["id"])
        if p and (parse_dt(p.get("at")) or limit) > limit:
            p = {**p, "clean": p["text_pct"] <= CLEAN_MAX_PCT and p["chars"] <= CLEAN_MAX_CHARS}
            v["thumb"] = p
            continue
        t = thumb_text(v["id"])
        if t:
            v["thumb"] = t


# ---------------------------------------------------------------- gravar

def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def read_all() -> dict:
    """A lista do site junto com os dados que só a análise usa (que antes ficavam no mesmo arquivo)."""
    extra = {k: v for k, v in read_json(EXTRA_PATH).items() if k in EXTRA_KEYS}
    return {**extra, **read_json(DATA_PATH)}


def write_all(data: dict) -> None:
    """Separa o que o site mostra do que só a análise usa e grava os dois arquivos."""
    old = read_json(EXTRA_PATH)
    parts = {**(old.get("parts") or {}), **{v["id"]: v["parts"] for v in data["videos"] if v.get("parts")}}
    ids = {v["id"] for v in data["videos"]}
    extra = {"parts": {k: p for k, p in parts.items() if k in ids},
             **{k: data[k] for k in EXTRA_KEYS if data.get(k)}}
    site = {k: v for k, v in data.items() if k not in EXTRA_KEYS}
    site["videos"] = [{k: x for k, x in v.items() if k not in ("parts", "detail_at")} for v in data["videos"]]
    DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    DATA_PATH.write_text(json.dumps(site, ensure_ascii=False, separators=(",", ":")) + "\n", "utf-8")
    EXTRA_PATH.write_text(json.dumps(extra, ensure_ascii=False, indent=1) + "\n", "utf-8")


def save(data: dict) -> None:
    if not PUSH:
        write_all(data)
        return
    git("config", "user.name", "github-actions[bot]")
    git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
    for attempt in range(6):
        git("fetch", "--quiet", "origin")
        git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        write_all(data)
        git("add", DATA_REL, EXTRA_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return
        git("commit", "--quiet", "-m", f"sugestões: {len(data['videos'])} vídeo(s) do canal para a Bilibili")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError(f"Não consegui gravar {DATA_REL} no repositório")


def prune() -> int:
    """Tira da lista já gravada os vídeos que entraram na fila ou apareceram na conta da Bilibili desde a
    última análise (roda de hora em hora no workflow da fila, depois de atualizar data/bilibili.json).
    Assim o site não depende só da comparação simples de título dele para esconder o que já foi enviado."""
    for attempt in range(6):
        if PUSH:
            git("fetch", "--quiet", "origin")
            git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        mixed = any(k in read_json(DATA_PATH) for k in EXTRA_KEYS)  # arquivo de antes da separação
        data = read_all()
        if not data.get("videos"):
            return 0
        ids, titles, cores = known_on_bilibili()
        keep = [v for v in data["videos"] if not is_known(v, ids, titles, cores)]
        gone = len(data["videos"]) - len(keep)
        if not gone and not mixed:
            log("[sugestões] nenhuma sugestão nova na fila ou na Bilibili")
            return 0
        data["videos"] = keep
        write_all(data)
        log(f"[sugestões] {gone} sugestão(ões) já na fila ou na Bilibili saíram da lista")
        if not PUSH:
            return 0
        git("config", "user.name", "github-actions[bot]")
        git("config", "user.email", "41898299+github-actions[bot]@users.noreply.github.com")
        git("add", DATA_REL, EXTRA_REL)
        git("commit", "--quiet", "-m", f"sugestões: {gone} já na fila ou na Bilibili saíram da lista")
        if git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False).returncode == 0:
            return 0
        time.sleep(2 + attempt * 3)
    log("[sugestões] não consegui gravar a lista sem os já enviados")
    return 0


def main() -> int:
    if "--prune" in sys.argv[1:]:
        return prune()
    old = read_all()
    cid = channel_id()
    if not cid:
        log("[sugestões] não sei qual é o seu canal: crie a variável YOUTUBE_CHANNEL_ID (UC...)")
        return 1
    key = (os.environ.get("YOUTUBE_API_KEY") or "").strip()
    source = "api" if key else "yt-dlp"
    try:
        if not key:
            raise RuntimeError("sem YOUTUBE_API_KEY")
        name, videos = catalog_api(key, cid)
    except Exception as e:  # noqa: BLE001
        if key:
            log(f"[sugestões] Data API falhou ({e}); usando yt-dlp")
        source = "yt-dlp"
        name, videos = catalog_ytdlp(cid)

    recent = {v["id"]: v for v in read_json(RECENT_PATH).get("videos") or []}
    for v in videos:  # o feed do canal já sabe quais recentes são Shorts/lives
        r = recent.get(v["id"]) or {}
        v["short"] = bool(v["short"] or r.get("short"))
        v["live"] = bool(v["live"] or r.get("live"))
    regular = [v for v in videos if not v["short"] and not v["live"]
               and not (0 < v["duration"] <= SHORT_SEC and "#short" in v["title"].lower())]
    log(f"[sugestões] {len(videos)} vídeo(s) no canal, {len(regular)} sem Shorts nem lives (fonte: {source})")

    ids, titles, cores = known_on_bilibili()
    load_hidden()
    cache = old.get("cache") or {}
    score(regular)  # a nota usa o canal todo como referência, inclusive o que já foi enviado
    free = [v for v in regular if not is_known(v, ids, titles, cores)]
    free.sort(key=lambda v: (-v["score"], -v["views"]))
    if source == "yt-dlp":
        # A aba "Vídeos" não traz curtidas, comentários nem data: lê a página dos candidatos mais promissores
        # (pela nota provisória) e calcula de novo
        details_ytdlp(free[:DETAIL_MAX], cache)
        regular = [v for v in regular if not v["live"]]
        score(regular)
        free = [v for v in regular if not is_known(v, ids, titles, cores)]
        free.sort(key=lambda v: (-v["score"], -v["views"]))
        limit = now() - timedelta(days=60)
        cache = {k: c for k, c in cache.items() if (parse_dt(c.get("at")) or limit) > limit}
    top = free[:KEEP]
    log(f"[sugestões] {len(regular) - len(free)} já na fila, na Bilibili ou tirados da lista ({len(HIDDEN)}); analisando a thumb de {len(top)}")
    add_thumbs(top, old)

    # Thumbs limpas são raras entre os mais bem avaliados: continua descendo a lista (lendo mais thumbs)
    # até ter CLEAN_MIN limpas, para o filtro "Thumb limpa" do site ter o que mostrar. Os limpos achados
    # entram no fim da lista (depois dos KEEP melhores); a leitura dos outros fica guardada em "thumbs".
    extra, scanned = [], []
    clean_n = sum(1 for v in top if (v.get("thumb") or {}).get("clean"))
    rest = free[KEEP:KEEP + CLEAN_SCAN]
    for i in range(0, len(rest), 25):
        if clean_n >= CLEAN_MIN:
            break
        chunk = rest[i:i + 25]
        add_thumbs(chunk, old)
        for v in chunk:
            scanned.append(v)
            if (v.get("thumb") or {}).get("clean"):
                extra.append(v)
                clean_n += 1
    log(f"[sugestões] {clean_n} thumb(s) limpa(s); {len(scanned)} thumb(s) a mais lida(s), {len(extra)} limpa(s) entre elas")
    thumbs = {v["id"]: {k: v["thumb"][k] for k in ("text_pct", "chars", "at")}
              for v in scanned if v.get("thumb") and not v["thumb"].get("clean")}
    limit = now() - timedelta(days=OCR_DAYS)
    for k, t in (old.get("thumbs") or {}).items():  # guarda as leituras ainda válidas de quem não foi lido agora
        if k not in thumbs and (parse_dt(t.get("at")) or limit) > limit:
            thumbs[k] = t
    top = top + extra

    # Filtro por jogo do site: garante os GAME_KEEP melhores de cada jogo, mesmo os que ficaram fora dos KEEP
    # gerais (quase todos os mais bem avaliados são de Warcraft 3). Entram no fim da lista, já com a thumb lida.
    have = {v["id"] for v in top}
    per_game: dict[str, int] = {}
    for v in top:
        per_game[v["game"]] = per_game.get(v["game"], 0) + 1
    more = []
    for v in free:
        if v["id"] in have or per_game.get(v["game"], 0) >= GAME_KEEP:
            continue
        per_game[v["game"]] = per_game.get(v["game"], 0) + 1
        more.append(v)
    add_thumbs(more, old)
    top = top + more
    log(f"[sugestões] {len(more)} a mais para o filtro por jogo; por jogo: " +
        ", ".join(f"{g} {n}" for g, n in sorted(per_game.items(), key=lambda x: -x[1])))

    keep = ("id", "title", "published", "duration", "views", "likes", "comments", "score", "game", "reasons",
            "parts", "thumb", "detail_at")
    out = [{k: v[k] for k in keep if v.get(k) is not None} for v in top]
    save({"checked_at": now().replace(microsecond=0).isoformat(), "channel_id": cid, "channel": name,
          "source": source, "catalog": len(regular), "clean_max_pct": CLEAN_MAX_PCT, "videos": out,
          "thumbs": thumbs, **({"cache": cache} if source == "yt-dlp" else {})})
    for v in out[:10]:
        t = v.get("thumb") or {}
        log(f"  {v['score']:3d}  {'limpa' if t.get('clean') else 'texto':5s} {t.get('text_pct', '?'):>5}%  {v['title'][:80]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
