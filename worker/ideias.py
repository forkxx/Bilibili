"""Aba Ideias: mural de referências das redes e "Fazer a minha versão".

Arquivo de controle: ideias/referencias.json (editado pelo site em docs/ideias.html).

Cada referência ("item"):
  url, game, tags, note           o que você colou e marcou no site
  image                           print enviado pelo site (ideias/in/<id>.<ext>), opcional
  meta_status: new | done | error os dados do post (título, perfil, imagem, números)
  meta: {platform, title, author, author_url, text, thumb, stats}
  gen: {status: new | working | done | error, game, hint, step, error}
  versions: [{at, game, hint, why, structure, ideas: [...]}]   ideias geradas, a mais nova no fim

Dados do post, sem login:
  - YouTube: oEmbed + API de dados (views, curtidas, comentários) se houver YOUTUBE_API_KEY
  - TikTok e X: oEmbed público
  - Reddit: o .json do post (texto, votos, comentários, imagem)
  - Instagram e Facebook: oEmbed da Meta com FACEBOOK_PAGE_TOKEN (só funciona se o app tiver o
    recurso "oEmbed Read"); senão as tags og: da página; se nada vier, o site pede um print
  - qualquer outro site: as tags og: da página

"Fazer a minha versão": o Claude (secret ANTHROPIC_API_KEY) olha a imagem e o texto do post, explica por
que ele prende e devolve 4 ideias adaptadas ao jogo escolhido, usando os seus vídeos recentes
(data/youtube.json) como material.
"""

from __future__ import annotations

import base64
import html
import io
import json
import os
import re
import subprocess
import sys
import time
import traceback
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_REL = "ideias/referencias.json"
DATA_PATH = ROOT / DATA_REL
IMG_REL = "ideias/img"
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
RUN_URL = os.environ.get("RUN_URL", "")
CLAUDE_MODEL = os.environ.get("CLAUDE_MODEL") or "claude-opus-5-5"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"


def log(*a):
    print(*a, flush=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


# ---------------------------------------------------------------- git / arquivo de controle

def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def load_data() -> dict:
    if not DATA_PATH.exists():
        return {"items": []}
    data = json.loads(DATA_PATH.read_text("utf-8"))
    data.setdefault("items", [])
    return data


def write_data(data: dict) -> None:
    DATA_PATH.parent.mkdir(parents=True, exist_ok=True)
    DATA_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")


def update_item(item_id: str, fn, message: str, files: dict[str, bytes] | None = None) -> dict | None:
    """Aplica fn(item) na versão mais nova do arquivo e faz push (sempre parte do estado remoto)."""
    for attempt in range(6):
        if PUSH:
            git("fetch", "--quiet", "origin", BRANCH)
            git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        data = load_data()
        item = next((j for j in data["items"] if j.get("id") == item_id), None)
        if item is None:
            log(f"Referência {item_id} foi removida; ignorando.")
            return None
        fn(item)
        item["updated_at"] = now_iso()
        write_data(data)
        for rel, content in (files or {}).items():
            p = ROOT / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(content)
        if not PUSH:
            return item
        git("add", DATA_REL, *(files or {}).keys())
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return item
        git("commit", "--quiet", "-m", f"ideias: {message}")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return item
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar ideias/referencias.json no repositório")


def set_fields(item_id: str, message: str, files: dict[str, bytes] | None = None, **fields):
    return update_item(item_id, lambda j: j.update(fields), message, files)


def set_gen(item_id: str, message: str, **fields):
    def fn(j):
        j["gen"] = {**(j.get("gen") or {}), **fields}
    return update_item(item_id, fn, message)


# ---------------------------------------------------------------- rede

def http_get(url: str, timeout: int = 25, accept: str = "*/*") -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": accept, "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(8_000_000)


def get_json(url: str, timeout: int = 25):
    return json.loads(http_get(url, timeout, "application/json").decode("utf-8", "replace"))


def platform_of(url: str) -> str:
    try:
        u = urllib.parse.urlparse(url)
    except ValueError:
        return "Link"
    h = (u.hostname or "").lower().removeprefix("www.").removeprefix("m.")
    p = u.path.lower()
    if h in ("youtube.com", "youtu.be", "music.youtube.com"):
        return "Shorts" if p.startswith("/shorts/") else "YouTube"
    if h.endswith("tiktok.com"):
        return "TikTok"
    if h.endswith("instagram.com"):
        return "Reels" if p.startswith(("/reel/", "/reels/")) else "Instagram"
    if h.endswith("facebook.com") or h == "fb.watch":
        return "Facebook"
    if h in ("x.com", "twitter.com", "mobile.twitter.com"):
        return "X"
    if h.endswith("reddit.com") or h == "redd.it":
        return "Reddit"
    if h.endswith("twitch.tv"):
        return "Twitch"
    if h.endswith("bilibili.com") or h == "b23.tv":
        return "Bilibili"
    if h.endswith("threads.net") or h.endswith("threads.com"):
        return "Threads"
    if h == "bsky.app":
        return "Bluesky"
    if h.endswith("kwai.com"):
        return "Kwai"
    return h or "Link"


def youtube_id(url: str) -> str | None:
    u = urllib.parse.urlparse(url)
    h = (u.hostname or "").lower()
    if h == "youtu.be":
        return u.path.strip("/").split("/")[0] or None
    if h.endswith("youtube.com"):
        q = urllib.parse.parse_qs(u.query).get("v")
        if q:
            return q[0]
        m = re.match(r"^/(shorts|live|embed)/([^/?#]+)", u.path)
        if m:
            return m.group(2)
    return None


def strip_tags(s: str) -> str:
    s = re.sub(r"<br\s*/?>", "\n", s or "", flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"[ \t]+", " ", html.unescape(s)).strip()


def og_tags(url: str) -> dict:
    page = http_get(url, accept="text/html").decode("utf-8", "replace")
    tags: dict[str, str] = {}
    for m in re.finditer(r"<meta\s+[^>]*>", page, flags=re.I):
        tag = m.group(0)
        k = re.search(r'(?:property|name)\s*=\s*["\']([^"\']+)["\']', tag, flags=re.I)
        v = re.search(r'content\s*=\s*["\']([^"\']*)["\']', tag, flags=re.I)
        if k and v and k.group(1).lower() not in tags:
            tags[k.group(1).lower()] = html.unescape(v.group(1))
    t = re.search(r"<title[^>]*>(.*?)</title>", page, flags=re.I | re.S)
    if t:
        tags.setdefault("title", html.unescape(t.group(1)).strip())
    return tags


def fetch_meta(url: str) -> tuple[dict, str | None]:
    """Devolve (meta, url da imagem)."""
    plat = platform_of(url)
    meta: dict = {"platform": plat, "title": "", "author": "", "author_url": "", "text": "", "stats": {}}
    img = None
    notes = []

    def from_oembed(o: dict):
        nonlocal img
        meta["title"] = (o.get("title") or meta["title"] or "").strip()
        meta["author"] = (o.get("author_name") or meta["author"] or "").strip()
        meta["author_url"] = o.get("author_url") or meta["author_url"]
        if o.get("html") and not meta["text"] and plat in ("X", "Threads", "Bluesky"):
            meta["text"] = strip_tags(re.sub(r"&mdash;.*$", "", o["html"], flags=re.S))[:1500]
        img = o.get("thumbnail_url") or img

    try:
        if plat in ("YouTube", "Shorts"):
            from_oembed(get_json("https://www.youtube.com/oembed?format=json&url=" + urllib.parse.quote(url, safe="")))
            vid = youtube_id(url)
            key = os.environ.get("YOUTUBE_API_KEY")
            if vid:
                img = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
            if vid and key:
                d = get_json("https://www.googleapis.com/youtube/v3/videos?part=snippet,statistics&id="
                             f"{urllib.parse.quote(vid)}&key={urllib.parse.quote(key)}")
                if d.get("items"):
                    it = d["items"][0]
                    st = it.get("statistics", {})
                    meta["stats"] = {k: int(st[s]) for k, s in (("views", "viewCount"), ("likes", "likeCount"),
                                                                ("comments", "commentCount")) if st.get(s)}
                    meta["text"] = (it.get("snippet", {}).get("description") or "")[:1500]
                    meta["published"] = it.get("snippet", {}).get("publishedAt")
        elif plat == "TikTok":
            from_oembed(get_json("https://www.tiktok.com/oembed?url=" + urllib.parse.quote(url, safe="")))
            meta["text"], meta["title"] = meta["title"], meta["title"][:120]
        elif plat == "X":
            from_oembed(get_json("https://publish.twitter.com/oembed?omit_script=1&url=" + urllib.parse.quote(url, safe="")))
            meta["title"] = meta["text"][:120]
        elif plat == "Reddit":
            u = url.split("?")[0].rstrip("/") + "/.json?raw_json=1"
            d = get_json(u)
            post = d[0]["data"]["children"][0]["data"]
            meta.update(title=post.get("title", ""), author="u/" + post.get("author", ""),
                        author_url="https://www.reddit.com/r/" + post.get("subreddit", ""),
                        text=(post.get("selftext") or "")[:1500])
            meta["community"] = "r/" + post.get("subreddit", "")
            meta["stats"] = {"likes": int(post.get("score") or 0), "comments": int(post.get("num_comments") or 0)}
            prev = (post.get("preview") or {}).get("images") or []
            if prev:
                img = prev[0]["source"]["url"]
            elif str(post.get("thumbnail", "")).startswith("http"):
                img = post["thumbnail"]
        elif plat in ("Instagram", "Reels", "Facebook") and os.environ.get("FACEBOOK_PAGE_TOKEN"):
            kind = "instagram_oembed" if plat != "Facebook" else ("oembed_video" if "/videos/" in url or "/reel/" in url or "fb.watch" in url else "oembed_post")
            try:
                o = get_json(f"https://graph.facebook.com/v21.0/{kind}?url={urllib.parse.quote(url, safe='')}"
                             f"&access_token={urllib.parse.quote(os.environ['FACEBOOK_PAGE_TOKEN'])}")
                from_oembed(o)
            except Exception as e:  # noqa: BLE001
                notes.append(f"oEmbed da Meta: {str(e)[:120]}")
    except Exception as e:  # noqa: BLE001
        notes.append(str(e)[:200])

    if not (meta["title"] or meta["text"]) or not img:
        try:
            t = og_tags(url)
            meta["title"] = meta["title"] or t.get("og:title") or t.get("twitter:title") or ""
            meta["text"] = meta["text"] or t.get("og:description") or t.get("description") or ""
            img = img or t.get("og:image") or t.get("twitter:image")
            if not meta["author"]:
                meta["author"] = t.get("og:site_name", "") if plat not in ("Instagram", "Reels", "Facebook") else ""
        except Exception as e:  # noqa: BLE001
            notes.append("página: " + str(e)[:120])

    # Login/bloqueio costuma devolver um título genérico; não vale como dado do post
    if re.fullmatch(r"(instagram|facebook|log in.*|entrar.*|tiktok.*make your day)", meta["title"].strip(), flags=re.I):
        meta["title"] = ""
    meta["title"] = meta["title"].strip()[:300]
    meta["text"] = meta["text"].strip()[:1500]
    if notes:
        log("avisos:", notes)
    return meta, img


def save_image(url: str) -> tuple[bytes, str] | None:
    try:
        from PIL import Image
        raw = http_get(url, accept="image/*")
        im = Image.open(io.BytesIO(raw)).convert("RGB")
        im.thumbnail((1280, 1280))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=84)
        return buf.getvalue(), "jpg"
    except Exception as e:  # noqa: BLE001
        log(f"imagem não baixou: {e}")
        return None


def do_meta(item: dict) -> None:
    iid = item["id"]
    meta, img_url = fetch_meta(item["url"])
    files = {}
    if img_url:
        got = save_image(img_url)
        if got:
            rel = f"{IMG_REL}/{iid}.{got[1]}"
            files[rel] = got[0]
            meta["thumb"] = rel
    ok = bool(meta["title"] or meta["text"] or meta.get("thumb"))
    log(f"meta {iid}: {meta['platform']} · {meta['title'][:60]!r} · imagem={'thumb' in meta}")
    set_fields(iid, f"{iid} dados do post", files=files, meta=meta, meta_status="done" if ok else "error",
               meta_error=None if ok else "A rede não deixou ler este post sem login. Envie um print para o Claude ver o conteúdo.")


# ---------------------------------------------------------------- Claude

RULES = """Você é um estrategista de conteúdo para redes sociais que trabalha com um criador brasileiro de jogos de
estratégia em tempo real (RTS). Ele faz lives e vídeos em português (PT-BR) de Warcraft 3 Reforged (WC3),
Age of Empires 2 (AOE2), Age of Mythology Retold (AOM) e Batalha pela Terra-média 2 (BFME2): narração de
torneios, partidas ranqueadas, jogos com inscritos, mapas personalizados. Ele também publica na Bilibili
(público chinês), no Facebook e corta vídeos verticais para TikTok, Reels e Shorts.

Ele guarda postagens de outros perfis como referência e pede ideias parecidas para os jogos dele. Sua tarefa:
1. Entender por que a referência prende a atenção (gancho, formato, ritmo, emoção, promessa), em linguagem simples.
2. Resumir a estrutura reaproveitável em poucas palavras (ex.: "3 erros de iniciante, um por corte, pergunta no fim").
3. Propor ideias que ele consiga fazer de verdade, adaptadas ao jogo pedido, com termos que a comunidade usa
   (unidades, heróis, civilizações, builds, mapas, jogadores conhecidos só quando fizer sentido). Prefira usar
   material que ele já tem (os vídeos e lives recentes listados) e diga qual; quando precisar gravar algo novo, diga.
   Não copie a referência: mantenha o que faz ela funcionar e troque o conteúdo.
4. Escreva tudo em português do Brasil, direto, sem jargão de marketing. O gancho é a frase ou cena dos primeiros
   2 segundos. A legenda é o texto pronto para postar, com 2 a 5 hashtags no fim.
Se só houver o link e pouca informação sobre a referência, deduza com cuidado pelo que houver e diga isso em "why"."""

SCHEMA = {
    "type": "object",
    "properties": {
        "why": {"type": "string", "description": "Por que a referência prende, em 1 ou 2 frases"},
        "structure": {"type": "string", "description": "A estrutura reaproveitável, em uma linha curta"},
        "ideas": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "game": {"type": "string", "description": "WC3, AOE2, AOM ou BFME2"},
                    "hook": {"type": "string", "description": "Gancho dos primeiros 2 segundos"},
                    "format": {"type": "string", "description": "Rede e formato, ex.: TikTok/Reels vertical, 30 a 45 s"},
                    "material": {"type": "string", "description": "De onde tirar: vídeo recente específico, trecho, ou gravar novo"},
                    "outline": {"type": "array", "items": {"type": "string"}, "description": "3 a 5 passos do roteiro"},
                    "caption": {"type": "string", "description": "Legenda pronta, com hashtags"},
                },
                "required": ["title", "game", "hook", "format", "material", "outline", "caption"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["why", "structure", "ideas"],
    "additionalProperties": False,
}


def claude_json(content: list) -> dict:
    import anthropic
    client = anthropic.Anthropic()
    kw = dict(model=CLAUDE_MODEL, max_tokens=16000, system=RULES,
              messages=[{"role": "user", "content": content}],
              output_config={"effort": "high", "format": {"type": "json_schema", "schema": SCHEMA}})
    try:
        # Se o modelo principal recusar por engano, a API refaz o pedido num modelo reserva
        resp = client.beta.messages.create(betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kw)
    except TypeError:
        resp = client.messages.create(**kw)
    if resp.stop_reason == "refusal":
        raise RuntimeError("O Claude recusou analisar esta referência.")
    if resp.stop_reason == "max_tokens":
        raise RuntimeError("A resposta do Claude veio cortada; tente de novo.")
    text = next(b.text for b in resp.content if b.type == "text")
    return json.loads(text)


def image_block(rel: str) -> dict | None:
    p = ROOT / rel
    if not p.exists():
        return None
    try:
        from PIL import Image
        im = Image.open(p).convert("RGB")
        im.thumbnail((1568, 1568))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=88)
        return {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg",
                                            "data": base64.b64encode(buf.getvalue()).decode()}}
    except Exception as e:  # noqa: BLE001
        log(f"imagem {rel} não abriu: {e}")
        return None


def recent_videos(n: int = 25) -> list[str]:
    try:
        d = json.loads((ROOT / "data/youtube.json").read_text("utf-8"))
    except Exception:  # noqa: BLE001
        return []
    out, seen = [], set()
    for v in d.get("videos", []):
        t = (v.get("title") or "").strip()
        if t and t not in seen:
            seen.add(t)
            kind = "live" if v.get("live") else "short" if v.get("short") else "vídeo"
            out.append(f"- [{kind}, {str(v.get('published', ''))[:10]}] {t}")
        if len(out) >= n:
            break
    return out


def fmt_n(n) -> str:
    return f"{int(n):,}".replace(",", ".")


def do_gen(item: dict) -> None:
    iid = item["id"]
    gen = item.get("gen") or {}
    game = gen.get("game") or item.get("game") or ""
    set_gen(iid, f"{iid} gerando ideias", status="working", step="Pensando nas ideias", error=None, log_url=RUN_URL)
    meta = item.get("meta") or {}
    st = meta.get("stats") or {}
    lines = [f"Referência: {item['url']}", f"Rede: {meta.get('platform') or platform_of(item['url'])}"]
    if meta.get("author"):
        lines.append(f"Perfil: {meta['author']}" + (f" ({meta['community']})" if meta.get("community") else ""))
    if meta.get("title"):
        lines.append(f"Título: {meta['title']}")
    if meta.get("text") and meta.get("text") != meta.get("title"):
        lines.append(f"Texto do post:\n{meta['text'][:1200]}")
    nums = ", ".join(f"{fmt_n(st[k])} {lbl}" for k, lbl in (("views", "visualizações"), ("likes", "curtidas"),
                                                            ("comments", "comentários")) if st.get(k))
    if nums:
        lines.append(f"Números: {nums}")
    if item.get("tags"):
        lines.append("O que ele gostou nesta referência: " + ", ".join(item["tags"]))
    if item.get("note"):
        lines.append(f"Nota dele: {item['note']}")
    prev = (item.get("versions") or [])
    if prev and gen.get("more"):
        old = [i["title"] for v in prev for i in v.get("ideas", [])]
        lines.append("Ideias que ele já recebeu (não repita):\n" + "\n".join(f"- {t}" for t in old[-20:]))
    target = game if game else "o jogo que combinar melhor com cada ideia (pode misturar WC3, AOE2, AOM e BFME2)"
    lines.append(f"\nJogo pedido: {target}")
    if gen.get("hint"):
        lines.append(f"Pedido extra: {gen['hint']}")
    vids = recent_videos()
    if vids:
        lines.append("\nVídeos e lives recentes dele no YouTube (material disponível):\n" + "\n".join(vids))
    lines.append("\nDevolva 4 ideias.")

    content: list = []
    for rel in (item.get("image"), meta.get("thumb")):
        if rel:
            b = image_block(rel)
            if b:
                content.append(b)
    if content:
        lines.insert(0, "A(s) imagem(ns) acima são o print ou a capa da referência.")
    content.append({"type": "text", "text": "\n".join(lines)})
    out = claude_json(content)
    version = {"at": now_iso(), "game": game, "hint": gen.get("hint") or "", **out}

    def fn(j):
        j.setdefault("versions", []).append(version)
        j["gen"] = {"status": "done", "game": game}
    update_item(iid, fn, f"{iid} ideias prontas")


# ---------------------------------------------------------------- main

def main() -> int:
    data = load_data()
    meta_todo = [j["id"] for j in data["items"] if j.get("meta_status") == "new"]
    gen_todo = [j["id"] for j in data["items"] if (j.get("gen") or {}).get("status") == "new"]
    if not meta_todo and not gen_todo:
        log("Nada a fazer.")
        return 0
    for iid in meta_todo:
        item = next((j for j in load_data()["items"] if j.get("id") == iid), None)
        if not item:
            continue
        try:
            do_meta(item)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            set_fields(iid, f"{iid} erro nos dados", meta_status="error", meta_error=str(e)[:300])
    if gen_todo and not os.environ.get("ANTHROPIC_API_KEY"):
        for iid in gen_todo:
            set_gen(iid, f"{iid} sem chave", status="error", step=None,
                    error="Falta a chave da Anthropic: crie o secret ANTHROPIC_API_KEY no GitHub (veja o README).")
        return 0
    for iid in gen_todo:
        item = next((j for j in load_data()["items"] if j.get("id") == iid), None)
        if not item:
            continue
        log(f"== ideias {iid}")
        try:
            do_gen(item)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            set_gen(iid, f"{iid} erro", status="error", step=None, error=str(e)[:500], log_url=RUN_URL)
    return 0


if __name__ == "__main__":
    sys.exit(main())
