"""O canal inteiro do YouTube, todo dia: vídeos, lives e Shorts, sem depender da fila da Bilibili.

Alimenta a página Números ("Meu canal"), os "Vídeos antigos que voltaram a crescer" e o acervo que vira corte
(worker/acervo.py). Roda pelo workflow estatisticas.yml, antes da coleta por plataforma.

1. Lê as abas Vídeos, Lives e Shorts (worker/yt_tabs.py; ~1 minuto para 8 mil vídeos). Com YOUTUBE_API_KEY, as
   views de todos vêm exatas; sem ela, só as dos 45 mais novos (feeds), e as outras arredondadas pelo YouTube a
   partir de mil ("1,8 mil").
2. Guarda o histórico de cada vídeo. Só grava um ponto quando o número muda, então cabe em ~1 MB.
3. Resume para o site: últimos envios, mediana de cada tipo, ganho de 1 e 7 dias, quem puxa views (titulos.py),
   antigos que voltaram a crescer e os mais vistos do acervo.

Grava canal.json (o site lê) e historico.json (só este script) na branch "canal", sempre um commit só e sem
histórico, para a main não inchar.

  canal.json: {updated_at, source, days, channel: {views, gain1, gain7, count}, types: {video|live|short: {n, med}},
    videos: [{id, t, k, p, d, v, g1, g7, a}], rank: {"12m": {...}, "all": {...}},
    woke: [{id, t, k, p, d, v, g, days, usual, a}], archive: [{id, t, d, v}]}
  k = tipo (v, l, s), p = publicado, d = duração em s, a = 1 quando as views são arredondadas.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from statistics import median

sys.path.insert(0, str(Path(__file__).resolve().parent))
import notify  # noqa: E402
import titulos  # noqa: E402
import yt_suggest as ys  # noqa: E402
import yt_tabs  # noqa: E402

ROOT = ys.ROOT
BRANCH = "canal"
REPO = os.environ.get("GITHUB_REPOSITORY", "")
TOKEN = os.environ.get("GITHUB_TOKEN", "")
PUSH = os.environ.get("NO_PUSH") != "1" and bool(REPO and TOKEN)
OUT = Path(os.environ.get("CANAL_OUT", "/tmp/canal"))  # sem GitHub: onde ler e gravar
TABS = {"v": "videos", "l": "streams", "s": "shorts"}
KINDS = {"v": "video", "l": "live", "s": "short"}
BRT = timezone(timedelta(hours=-3))
EPOCH = datetime(2020, 1, 1).date()
KEEP_DAYS = 70       # histórico guardado de cada vídeo
LATEST = 40          # mais novos de cada tipo que vão para o site (e também os mais vistos e os que mais crescem)
TYPICAL_N = 30       # a mediana "típica" olha os últimos 30 de cada tipo...
TYPICAL_AGE = 3      # ...publicados há pelo menos 3 dias (um vídeo de hoje ainda não juntou views)
WOKE_AGE = 30        # "antigo" = publicado há mais de 30 dias
WOKE_MIN = 40        # ganho mínimo na semana para contar como "voltou a crescer"
WOKE_TIMES = 2.5     # e pelo menos 2,5 vezes o ritmo de antes
WOKE_MAX = 12
RENOTIFY_DAYS = 30   # o mesmo vídeo não avisa de novo antes disso
ARCHIVE_MIN, ARCHIVE_MAX = 180, 2 * 3600  # acervo para os Cortes: de 3 min a 2 h (uma live de 8 h levaria horas)
ARCHIVE_N = 120
log = ys.log


def day_no(d) -> int:
    return (d - EPOCH).days


def today() -> int:
    return day_no(datetime.now(BRT).date())


def step_of(v: int) -> int:
    """Tamanho do degrau do arredondamento do YouTube: 1,8 mil anda de 100 em 100; 18 mil, de mil em mil."""
    return 10 ** max(0, len(str(v)) - 2) if v >= 1000 else 1


# ---------------------------------------------------------------- histórico: [[dia, views, 1 se arredondado], ...]

def at(hist: list, day: int) -> list | None:
    """O ponto que valia nesse dia (o último até ele)."""
    return next((h for h in reversed(hist) if h[0] <= day), None)


def push(hist: list, day: int, views: int, rounded: bool) -> None:
    last = hist[-1] if hist else None
    if last and rounded and views <= last[1] < views + step_of(views):
        return  # "1,4 mil" depois de um 1.436 exato: é o mesmo número, e o exato vale mais
    if last and last[0] == day:
        hist.pop()
        last = hist[-1] if hist else None
    if not last or last[1] != views:
        hist.append([day, views, 1] if rounded and step_of(views) > 1 else [day, views])
    cut = day - KEEP_DAYS
    while len(hist) > 1 and hist[1][0] <= cut:
        hist.pop(0)


def gain(hist: list, day: int, days: int) -> int | None:
    """Ganho nos últimos `days` dias. None = sem medida naquele dia, ou a diferença cabe no arredondamento."""
    a, b = at(hist, day - days), hist[-1] if hist else None
    if not a or not b:
        return None
    diff = b[1] - a[1]
    if len(a) > 2 and 0 < diff < 2 * step_of(a[1]):
        return None  # de 1,4 mil para 1,5 mil pode ser 1 view ou 199
    return max(0, diff)


# ---------------------------------------------------------------- leitura do canal

def exact_api(key: str, ids: list[str]) -> dict[str, int]:
    out = {}
    for i in range(0, len(ids), 50):
        d = ys.get_json("https://www.googleapis.com/youtube/v3/videos", {"part": "statistics", "id": ",".join(ids[i:i + 50]), "key": key})
        out.update({v["id"]: int(v["statistics"]["viewCount"]) for v in d.get("items") or [] if "viewCount" in (v.get("statistics") or {})})
    return out


def collect(cid: str, hist: dict, day: int) -> str:
    """Atualiza hist["videos"] com o que o canal tem agora. Devolve de onde vieram os números."""
    vids = hist.setdefault("videos", {})
    now = datetime.now(timezone.utc)

    def read(k):
        try:
            return k, yt_tabs.tab(cid, TABS[k])
        except Exception as e:  # noqa: BLE001
            log(f"[canal] aba {TABS[k]}: {e}")
            return k, []

    with ThreadPoolExecutor(3) as pool:
        tabs = dict(pool.map(read, TABS))
    if not any(tabs.values()):
        raise RuntimeError("o YouTube não entregou nenhuma aba do canal")
    feed = yt_tabs.feeds(cid)
    key = (os.environ.get("YOUTUBE_API_KEY") or "").strip()
    exact, source = {i: f["views"] for i, f in feed.items() if f["views"] is not None}, "abas"
    if key:
        try:
            exact.update(exact_api(key, [v["id"] for rows in tabs.values() for v in rows]))
            source = "api"
        except Exception as e:  # noqa: BLE001
            log(f"[canal] a Data API falhou, sigo com os números das abas: {type(e).__name__}")
    shorts = {v["id"]: v for v in ys.read_json(ROOT / "data" / "yt-shorts.json").get("videos") or []}  # data e duração

    for k, rows in tabs.items():
        before = sum(1 for v in vids.values() if v["k"] == k)
        if len(rows) < 0.9 * before:
            log(f"[canal] aba {TABS[k]}: vieram {len(rows)} de {before}; não tiro nenhum da conta")
        else:
            have = {v["id"] for v in rows}
            for i in [i for i, v in vids.items() if v["k"] == k and i not in have]:
                del vids[i]  # apagado ou privado
        for pos, r in enumerate(rows):
            f = feed.get(r["id"]) or {}
            views = exact.get(r["id"], r["views"])
            if views is None:
                continue  # estreia ou live marcada
            v = vids.setdefault(r["id"], {"h": []})
            s = shorts.get(r["id"]) or {}
            guess = (now - timedelta(seconds=r["age"])).date().isoformat() if r["age"] else ""
            v.update(t=f.get("title") or r["title"], k=k, d=r["duration"] or s.get("duration") or v.get("d") or 0, o=pos,
                     # A data da aba é aproximada ("há 2 semanas"): vale a primeira vista, ou a exata quando existe
                     p=f.get("published") or s.get("published") or v.get("p") or guess)
            push(v["h"], day, views, r["id"] not in exact)
    log("[canal] " + ", ".join(f"{len(tabs[k])} {TABS[k]}" for k in TABS) + f" (fonte: {source})")

    try:
        total = yt_tabs.channel_total(cid)
    except Exception as e:  # noqa: BLE001
        log(f"[canal] total do canal: {e}")
        total = None
    if total:
        push(hist.setdefault("channel", []), day, total, False)
    days = hist.setdefault("days", [])
    if day not in days:
        days.append(day)
    hist["days"] = [d for d in days if d > day - KEEP_DAYS]
    return source


def seed(hist: dict, day: int) -> None:
    """Primeira vez: aproveita o histórico exato que stats/stats.json já tem dos vídeos da fila."""
    for v in (ys.read_json(ys.STATS_PATH).get("videos") or {}).values():
        pts = (v.get("history") or {}).get("youtube") or []
        h = [[day_no(datetime.fromisoformat(d).date()), n] for d, n in pts if isinstance(n, int)]
        h = [p for p in sorted(h) if day - KEEP_DAYS < p[0] < day]
        if v.get("yt_id") and h:
            hist["videos"][v["yt_id"]] = {"h": [p for i, p in enumerate(h) if not i or p[1] != h[i - 1][1]], "k": "v", "t": v.get("title") or ""}


# ---------------------------------------------------------------- resumo

def age_days(p: str) -> float | None:
    dt = ys.parse_dt(p)
    return (datetime.now(timezone.utc) - dt).total_seconds() / 86400 if dt else None


def woke(vids: dict, day: int) -> list[dict]:
    """Antigos que ganharam, na última semana, bem mais do que ganhavam antes."""
    out = []
    for i, v in vids.items():
        age, h = age_days(v["p"]), v["h"]
        if age is None or age < WOKE_AGE:
            continue
        days = 7 if at(h, day - 7) else day - h[0][0]  # histórico mais curto: compara com o que existe
        if days < 2:
            continue
        g = gain(h, day, days)
        floor = WOKE_MIN * days / 7
        if not g or g < floor:
            continue
        a, old = at(h, day - days), at(h, day - days - 21)
        # Ritmo de antes, no mesmo número de dias: das 3 semanas anteriores ou, sem elas, a média desde a publicação
        usual = (a[1] - old[1]) * days / 21 if old else a[1] * days / max(1.0, age - days)
        if g >= WOKE_TIMES * usual:
            out.append({"id": i, "t": v["t"], "k": v["k"], "p": v["p"], "d": v["d"], "v": h[-1][1], "g": g, "days": days,
                        "usual": round(usual), **({"a": 1} if len(a) > 2 or len(h[-1]) > 2 else {})})
    return sorted(out, key=lambda x: -x["g"] / x["days"])[:WOKE_MAX]


def summary(hist: dict, day: int, source: str) -> dict:
    vids = hist["videos"] = {i: v for i, v in hist["videos"].items() if "o" in v}  # sobras da semente fora do canal
    rows = []
    for i, v in vids.items():
        h = v["h"]
        r = {"id": i, "t": v["t"], "k": v["k"], "p": v["p"], "d": v["d"], "v": h[-1][1], "g1": gain(h, day, 1), "g7": gain(h, day, 7)}
        if len(h[-1]) > 2:
            r["a"] = 1
        rows.append((v["o"], {k: x for k, x in r.items() if x is not None}))
    rows.sort(key=lambda x: x[0])
    types, pick = {}, {}
    for k, name in KINDS.items():
        mine = [r for _, r in rows if r["k"] == k]
        ripe = [r["v"] for r in mine if (age_days(r["p"]) or 0) >= TYPICAL_AGE][:TYPICAL_N]
        types[name] = {"n": len(mine), "med": int(median(ripe)) if ripe else 0}
        for group in (mine, sorted(mine, key=lambda r: -r["v"]), sorted((r for r in mine if r.get("g1")), key=lambda r: -r["g1"]),
                      sorted((r for r in mine if r.get("g7")), key=lambda r: -r["g7"])):
            pick.update({r["id"]: r for r in group[:LATEST]})
    long = [r for _, r in rows if r["k"] == "v"]
    recent = [r for r in long if (age_days(r["p"]) or 9e9) <= 360]
    ch = hist.get("channel") or []
    awake = woke(vids, day)
    first = {w["id"]: n for n, w in enumerate(awake)}
    archive = sorted((r for r in long if ARCHIVE_MIN <= r["d"] <= ARCHIVE_MAX and (age_days(r["p"]) or 0) > WOKE_AGE),
                     key=lambda r: (first.get(r["id"], 99), -r["v"]))[:ARCHIVE_N]
    return {
        "updated_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(), "source": source,
        "days": day - min(hist["days"]),
        "channel": {"views": ch[-1][1] if ch else None, "gain1": gain(ch, day, 1), "gain7": gain(ch, day, 7), "count": len(rows)},
        "types": types, "videos": sorted(pick.values(), key=lambda r: ys.parse_dt(r["p"]) or ys.parse_dt("2000-01-01"), reverse=True),
        "rank": {"12m": titulos.rank(recent, 3), "all": titulos.rank(long, 8)},
        "woke": awake, "archive": [{k: r[k] for k in ("id", "t", "d", "v")} for r in archive],
    }


def tell(hist: dict, awake: list[dict], day: int) -> None:
    """Aviso no celular só com os que acordaram agora."""
    told = hist.setdefault("told", {})
    new = [w for w in awake if day - told.get(w["id"], -999) >= RENOTIFY_DAYS]
    told.update({w["id"]: day for w in new})
    hist["told"] = {i: d for i, d in told.items() if day - d < RENOTIFY_DAYS}
    if not new or notify.only_errors():
        return
    num = lambda n: f"{n:,}".replace(",", ".")  # noqa: E731
    title = "Um vídeo antigo voltou a crescer" if len(new) == 1 else f"{len(new)} vídeos antigos voltaram a crescer"
    top = new[0]
    notify.send({"title": title, "body": f"+{num(top['g'])} views em {top['days']} dias: {top['t']}", "tag": "acordou", "url": "stats.html#acordaram"})


# ---------------------------------------------------------------- gravação

def load_hist() -> dict:
    if not PUSH:
        return ys.read_json(OUT / "historico.json")
    r = subprocess.run(["git", "fetch", "--quiet", "--depth", "1", "origin", BRANCH], cwd=ROOT, capture_output=True, text=True)
    if r.returncode:
        if "couldn't find remote ref" in r.stderr:
            return {}  # primeira vez
        raise RuntimeError(f"não consegui ler o histórico do canal: {r.stderr.strip()[:300]}")
    return json.loads(subprocess.run(["git", "show", "FETCH_HEAD:historico.json"], cwd=ROOT, capture_output=True, text=True, check=True).stdout)


def save(files: dict[str, dict]) -> None:
    texts = {name: json.dumps(d, ensure_ascii=False, separators=(",", ":")) for name, d in files.items()}
    log("[canal] " + ", ".join(f"{n} {len(t.encode()) // 1024} KB" for n, t in texts.items()))
    if not PUSH:
        OUT.mkdir(parents=True, exist_ok=True)
        for name, t in texts.items():
            (OUT / name).write_text(t, "utf-8")
        return
    import requests

    def api(method: str, path: str, body: dict):
        return requests.request(method, f"https://api.github.com/repos/{REPO}{path}", json=body, timeout=60,
                                headers={"Authorization": f"Bearer {TOKEN}", "Accept": "application/vnd.github+json"})
    tree = api("POST", "/git/trees", {"tree": [{"path": n, "mode": "100644", "type": "blob", "content": t} for n, t in texts.items()]})
    tree.raise_for_status()
    commit = api("POST", "/git/commits", {"message": "números do canal", "tree": tree.json()["sha"], "parents": []})
    commit.raise_for_status()
    sha = commit.json()["sha"]
    r = api("PATCH", f"/git/refs/heads/{BRANCH}", {"sha": sha, "force": True})
    if r.status_code in (404, 422):
        r = api("POST", "/git/refs", {"ref": f"refs/heads/{BRANCH}", "sha": sha})
    r.raise_for_status()


def main() -> int:
    cid = ys.channel_id()
    if not cid:
        log("[canal] não sei qual é o seu canal: crie a variável YOUTUBE_CHANNEL_ID (UC...)")
        return 1
    day = today()
    hist = load_hist()
    if not hist.get("videos"):
        hist = {"videos": {}}
        seed(hist, day)
    source = collect(cid, hist, day)
    data = summary(hist, day, source)
    tell(hist, data["woke"], day)
    save({"canal.json": data, "historico.json": hist})
    log(f"[canal] {len(data['woke'])} antigo(s) voltaram a crescer; típico: " + ", ".join(f"{k} {t['med']}" for k, t in data["types"].items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
