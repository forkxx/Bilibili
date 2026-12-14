"""Traduz o texto das thumbnails para chinês simplificado, mantendo o resto da imagem.

Arquivo de controle: thumbs/jobs.json (editado pelo site em docs/thumbs.html).

Por pedido ("job", campo "status"):
  new       -> o worker lê a thumb, escolhe a tradução e edita a imagem
  working   -> em andamento (campo "step" diz a etapa)
  question  -> não ficou claro qual texto traduzir; o site mostra a pergunta ("question") e as opções
  done      -> pronto: "result" tem a tradução, a explicação e o caminho do PNG
  error     -> falhou (veja "error")

Etapas:
  1. Claude (API da Anthropic, secret ANTHROPIC_API_KEY) olha a thumb, acha os textos, decide quais traduzir
     (nomes, logos e marcas ficam), interpreta a intenção da frase e escolhe a tradução, com alternativas,
     significado por partes e explicação. Se não der para saber qual texto traduzir, pergunta antes de editar.
  2. Edição da imagem:
     - Google Gemini (secret GEMINI_API_KEY, opcional): troca o texto e reconstrói o fundo. O resultado é
       recortado só na área do texto e colado sobre a original, para o resto da imagem ficar idêntico.
     - Editor próprio (sem chave, sempre disponível como reserva): acha as linhas de texto com OCR, apaga
       com inpainting e escreve o chinês com fonte pesada, contorno e sombra, na mesma posição e inclinação.
  3. Claude confere a imagem final (chinês correto, nada cortado, nenhum texto antigo sobrando). Se a versão
     do Gemini não passar, tenta de novo uma vez e depois usa o editor próprio.

Saída: thumbs/out/<id>.png (1920×1080 quando a original é 16:9; senão o tamanho original, sem cortar).
"""

from __future__ import annotations

import base64
import io
import json
import math
import os
import subprocess
import sys
import time
import traceback
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
JOBS_REL = "thumbs/jobs.json"
JOBS_PATH = ROOT / JOBS_REL
OUT_REL = "thumbs/out"
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
RUN_URL = os.environ.get("RUN_URL", "")

CLAUDE_MODEL = os.environ.get("CLAUDE_MODEL") or "claude-opus-5-5"
GEMINI_MODEL = os.environ.get("GEMINI_IMAGE_MODEL") or "gemini-3-pro-image"
FONT_DIR = Path(os.environ.get("THUMB_FONT_DIR") or Path.home() / ".cache" / "thumb-fonts")
FONTS = {
    # Smiley Sans (得意黑): condensada e inclinada, com cara de chamada de thumb. Licença OFL.
    "smiley": ("SmileySans-Oblique.ttf",
               "https://github.com/atelier-anchor/smiley-sans/releases/download/v2.0.1/smiley-sans-v2.0.1.zip"),
    # Noto Sans SC Black: reta e bem pesada. Licença OFL.
    "noto": ("NotoSansSC-Black.otf",
             "https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/SubsetOTF/SC/NotoSansSC-Black.otf"),
}
OUT_16x9 = (1920, 1080)


def log(*a):
    print(*a, flush=True)


def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


# ---------------------------------------------------------------- git / arquivo de controle

def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], cwd=ROOT, check=check, text=True, capture_output=True)


def load_jobs() -> dict:
    if not JOBS_PATH.exists():
        return {"items": []}
    data = json.loads(JOBS_PATH.read_text("utf-8"))
    data.setdefault("items", [])
    return data


def write_jobs(data: dict) -> None:
    JOBS_PATH.parent.mkdir(parents=True, exist_ok=True)
    JOBS_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", "utf-8")


def update_job(job_id: str, fn, message: str, files: dict[str, bytes] | None = None) -> dict | None:
    """Aplica fn(job) na versão mais nova de thumbs/jobs.json e faz push (sempre parte do estado remoto)."""
    for attempt in range(6):
        if PUSH:
            git("fetch", "--quiet", "origin", BRANCH)
            git("reset", "--quiet", "--hard", "origin/" + BRANCH)
        data = load_jobs()
        job = next((j for j in data["items"] if j.get("id") == job_id), None)
        if job is None:
            log(f"Pedido {job_id} foi removido; ignorando.")
            return None
        fn(job)
        job["updated_at"] = now_iso()
        write_jobs(data)
        for rel, content in (files or {}).items():
            p = ROOT / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(content)
        if not PUSH:
            return job
        git("add", JOBS_REL, *(files or {}).keys())
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return job
        git("commit", "--quiet", "-m", f"thumbs: {message}")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return job
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar thumbs/jobs.json no repositório")


def set_job(job_id: str, message: str, files: dict[str, bytes] | None = None, **fields):
    return update_job(job_id, lambda j: j.update(fields), message, files)


# ---------------------------------------------------------------- imagem de entrada

def http_get(url: str, timeout: int = 30) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (thumb-translate)"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def load_source(job: dict) -> Image.Image:
    src = job.get("source") or {}
    if src.get("path"):
        return Image.open(ROOT / src["path"]).convert("RGB")
    vid = src.get("video_id")
    if vid:
        for name in ("maxresdefault", "sddefault", "hqdefault"):
            try:
                im = Image.open(io.BytesIO(http_get(f"https://i.ytimg.com/vi/{vid}/{name}.jpg"))).convert("RGB")
                if im.width >= 480:
                    return im
            except Exception as e:  # noqa: BLE001
                log(f"thumb {name}: {e}")
    raise RuntimeError("Não achei a imagem da thumb (envie o arquivo ou confira o link do YouTube).")


def output_size(w: int, h: int) -> tuple[int, int]:
    """1920×1080 quando a original é 16:9; senão mantém o enquadramento (só aumenta se for pequena)."""
    if abs(w / h - 16 / 9) < 0.03:
        return OUT_16x9
    scale = max(1.0, 1280 / max(w, h))
    return round(w * scale), round(h * scale)


def png_bytes(im: Image.Image) -> bytes:
    buf = io.BytesIO()
    im.save(buf, "PNG", optimize=True)
    return buf.getvalue()


def b64_image(im: Image.Image, fmt: str = "PNG") -> str:
    buf = io.BytesIO()
    im.save(buf, fmt, **({"quality": 95} if fmt == "JPEG" else {}))
    return base64.b64encode(buf.getvalue()).decode()


# ---------------------------------------------------------------- Claude

def claude_size(width: int, height: int, max_edge: int = 2576, max_tokens: int = 4784) -> tuple[int, int]:
    """Tamanho em que o Claude (modelos 4.7+) enxerga a imagem; as coordenadas voltam nesse espaço."""
    def fits(w, h):
        return (math.ceil(w / 28) * 28 <= max_edge and math.ceil(h / 28) * 28 <= max_edge
                and math.ceil(w / 28) * math.ceil(h / 28) <= max_tokens)
    if fits(width, height):
        return width, height
    if height > width:
        h, w = claude_size(height, width, max_edge, max_tokens)
        return w, h
    aspect = width / height
    lo, hi = 1, width
    while lo + 1 < hi:
        mid = (lo + hi) // 2
        if fits(mid, max(round(mid / aspect), 1)):
            lo = mid
        else:
            hi = mid
    return lo, max(round(lo / aspect), 1)


RULES = """Você adapta textos de thumbnails brasileiras (videogames, YouTube) para chinês simplificado, para a Bilibili.
Regra final: TRADUZIR O TEXTO, NÃO REINVENTAR A THUMBNAIL.

Tradução e interpretação:
1. Identifique exatamente o texto que deve ser traduzido (a chamada principal da thumb, ou o trecho que o usuário pediu).
2. Interprete a frase no contexto cultural e linguístico brasileiro e a intenção emocional (humor, surpresa,
   provocação, indignação, exagero, ironia...).
3. Escolha uma expressão natural para falantes nativos de chinês, com o mesmo impacto, em vez de tradução literal.
   Ela precisa funcionar como chamada curta de thumbnail da Bilibili.
4. Não traduza nomes próprios, nicks, logos, marcas, nomes de jogos, HUD/interface do jogo nem marcas d'água.
5. Respeite a disposição original das linhas: cada linha visual traduzida recebe a sua parte da tradução, e a linha
   dominante (maior) continua sendo a dominante. Ex.: "ESSE CARA É" / "MALUCO!" -> "这个人" / "太疯狂了！".
6. Use pontuação chinesa de largura total (！？，) quando a original tiver pontuação.
Exemplo de referência: "ESSE CARA É MALUCO!" -> "这个人太疯狂了！" (这个人 = esse cara / essa pessoa; 太 = muito, demais;
疯狂了 = é maluco, está completamente louco). Transmite surpresa e incredulidade com o tom informal e exagerado.

Escreva todas as explicações em português do Brasil, curtas e sem jargão."""

ANALYSIS_SCHEMA = {
    "type": "object",
    "properties": {
        "blocks": {
            "type": "array",
            "description": "Cada LINHA visual de texto da imagem, uma por item, em ordem de leitura.",
            "items": {
                "type": "object",
                "properties": {
                    "text": {"type": "string", "description": "O texto exatamente como aparece"},
                    "box": {"type": "array", "items": {"type": "integer"},
                            "description": "[x0, y0, x1, y1] em pixels absolutos da imagem recebida, justo nas letras"},
                    "angle": {"type": "number", "description": "Inclinação da linha em graus (positivo = sobe para a direita)"},
                    "role": {"type": "string", "enum": ["chamada", "nome_ou_marca", "interface_do_jogo", "outro"]},
                    "translate": {"type": "boolean"},
                    "dominant": {"type": "boolean", "description": "É a linha de maior destaque"},
                },
                "required": ["text", "box", "angle", "role", "translate", "dominant"],
                "additionalProperties": False,
            },
        },
        "ambiguous": {"type": "boolean", "description": "true só se não der para saber qual texto traduzir"},
        "question": {"type": "string", "description": "Pergunta curta ao usuário quando ambiguous; senão vazio"},
        "options": {"type": "array", "items": {"type": "string"}, "description": "Opções de texto a traduzir quando ambiguous"},
        "source_phrase": {"type": "string", "description": "A frase original que será traduzida (linhas juntas)"},
        "emotion": {"type": "string", "description": "Intenção emocional em poucas palavras"},
        "translations": {
            "type": "array",
            "description": "De 1 a 3 traduções possíveis; a primeira é a recomendada",
            "items": {
                "type": "object",
                "properties": {
                    "lines": {"type": "array", "items": {"type": "string"},
                              "description": "Uma entrada por bloco com translate=true, na mesma ordem"},
                    "pinyin": {"type": "string"},
                    "parts": {"type": "array", "items": {
                        "type": "object",
                        "properties": {"zh": {"type": "string"}, "meaning": {"type": "string"}},
                        "required": ["zh", "meaning"], "additionalProperties": False}},
                    "difference": {"type": "string", "description": "Como esta opção difere das outras (tom, força, registro)"},
                },
                "required": ["lines", "pinyin", "parts", "difference"],
                "additionalProperties": False,
            },
        },
        "interpretation": {"type": "string", "description": "Interpretação contextual da frase brasileira"},
        "why": {"type": "string", "description": "Por que a tradução recomendada funciona para o público chinês"},
        "style": {
            "type": "object",
            "properties": {
                "fill": {"type": "string", "description": "Cor das letras em #rrggbb"},
                "outline": {"type": "string", "description": "Cor do contorno em #rrggbb (ou vazio se não tem)"},
                "shadow": {"type": "boolean"},
                "italic": {"type": "boolean", "description": "Letras inclinadas/itálicas"},
                "align": {"type": "string", "enum": ["left", "center", "right"]},
            },
            "required": ["fill", "outline", "shadow", "italic", "align"],
            "additionalProperties": False,
        },
    },
    "required": ["blocks", "ambiguous", "question", "options", "source_phrase", "emotion", "translations",
                 "interpretation", "why", "style"],
    "additionalProperties": False,
}

VERIFY_SCHEMA = {
    "type": "object",
    "properties": {
        "chinese_read": {"type": "string", "description": "O texto chinês que você lê na imagem editada"},
        "text_ok": {"type": "boolean", "description": "Os caracteres batem exatamente com os esperados, legíveis e sem cortes"},
        "old_text_left": {"type": "boolean", "description": "Sobrou algum pedaço do texto original traduzido"},
        "preserved": {"type": "boolean", "description": "Pessoas, rostos, logos, fundo, efeitos e cores continuam iguais"},
        "hierarchy_ok": {"type": "boolean", "description": "A linha dominante continua dominante e a posição é parecida"},
        "note": {"type": "string", "description": "Uma frase em português sobre o resultado ou o problema"},
    },
    "required": ["chinese_read", "text_ok", "old_text_left", "preserved", "hierarchy_ok", "note"],
    "additionalProperties": False,
}


def claude_client():
    import anthropic
    return anthropic.Anthropic()


def claude_json(content: list, schema: dict, effort: str = "high") -> dict:
    client = claude_client()
    kw = dict(model=CLAUDE_MODEL, max_tokens=16000, system=RULES,
              messages=[{"role": "user", "content": content}],
              output_config={"effort": effort, "format": {"type": "json_schema", "schema": schema}})
    try:
        # Se o modelo principal recusar por engano, a API refaz o pedido num modelo reserva
        resp = client.beta.messages.create(betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kw)
    except TypeError:
        resp = client.messages.create(**kw)
    if resp.stop_reason == "refusal":
        raise RuntimeError("O Claude recusou analisar esta imagem.")
    if resp.stop_reason == "max_tokens":
        raise RuntimeError("A resposta do Claude veio cortada; tente de novo.")
    text = next(b.text for b in resp.content if b.type == "text")
    return json.loads(text)


def image_block(im: Image.Image) -> dict:
    return {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64_image(im)}}


def analyze(im: Image.Image, job: dict) -> dict:
    cw, ch = claude_size(*im.size)
    small = im.resize((cw, ch), Image.LANCZOS) if (cw, ch) != im.size else im
    ask = [f"A imagem tem {cw}×{ch} pixels. Analise a thumbnail e prepare a tradução para chinês simplificado.",
           "Liste todas as linhas de texto visíveis com caixas justas em pixels absolutos dessa imagem.",
           "Marque translate=true só nas linhas da chamada que devem virar chinês."]
    if job.get("target_text"):
        ask.append(f'O usuário pediu para traduzir este texto: "{job["target_text"]}". Traduza só ele.')
    else:
        ask.append("O usuário não disse qual texto: traduza a chamada principal. Pergunte (ambiguous=true) só se "
                   "houver duas ou mais chamadas diferentes e não der para saber qual traduzir.")
    if job.get("hint"):
        ask.append(f'Preferência do usuário sobre a tradução: "{job["hint"]}".')
    data = claude_json([image_block(small), {"type": "text", "text": "\n".join(ask)}], ANALYSIS_SCHEMA)
    # coordenadas de volta para o tamanho original
    sx, sy = im.width / cw, im.height / ch
    for b in data["blocks"]:
        x0, y0, x1, y1 = (list(b["box"]) + [0, 0, 0, 0])[:4]
        b["box"] = [round(min(x0, x1) * sx), round(min(y0, y1) * sy), round(max(x0, x1) * sx), round(max(y0, y1) * sy)]
    n = sum(1 for b in data["blocks"] if b["translate"])
    for t in data["translations"]:
        t["lines"] = fit_lines(t["lines"], n)
    return data


def normalize_manual(a: dict, im: Image.Image) -> dict:
    """Resposta colada do app do Claude: completa os campos que faltarem e passa as caixas de 0-1000 para pixels."""
    a = dict(a)
    blocks = []
    for b in a.get("blocks") or []:
        box = [float(v) for v in (list(b.get("box") or []) + [0, 0, 0, 0])[:4]]
        x0, y0, x1, y1 = (v / 1000 for v in box)
        blocks.append({
            "text": str(b.get("text") or ""), "angle": float(b.get("angle") or 0),
            "box": [round(min(x0, x1) * im.width), round(min(y0, y1) * im.height),
                    round(max(x0, x1) * im.width), round(max(y0, y1) * im.height)],
            "role": b.get("role") or ("chamada" if b.get("translate") else "outro"),
            "translate": bool(b.get("translate")), "dominant": bool(b.get("dominant")),
        })
    if blocks and not any(b["dominant"] for b in blocks if b["translate"]):
        tr = [b for b in blocks if b["translate"]]
        if tr:
            max(tr, key=lambda b: b["box"][3] - b["box"][1])["dominant"] = True
    n = sum(1 for b in blocks if b["translate"])
    trans = []
    for t in a.get("translations") or []:
        lines = t.get("lines") or []
        if isinstance(lines, str):
            lines = [lines]
        trans.append({"lines": fit_lines([str(x) for x in lines], n), "pinyin": t.get("pinyin") or "",
                      "parts": [p for p in (t.get("parts") or []) if isinstance(p, dict) and "zh" in p],
                      "difference": t.get("difference") or ""})
    if not n or not trans or not trans[0]["lines"]:
        raise RuntimeError("A resposta colada não tem texto para traduzir ou a tradução. Gere o pedido de novo.")
    style = {"fill": "#ffffff", "outline": "#000000", "shadow": True, "italic": False, "align": "center",
             **(a.get("style") or {})}
    a.update(blocks=blocks, translations=trans, style=style, ambiguous=False, question="", options=[], coords="px")
    for k in ("source_phrase", "emotion", "interpretation", "why"):
        a[k] = str(a.get(k) or "")
    return a


def fit_lines(lines: list[str], n: int) -> list[str]:
    """Garante uma linha de tradução por linha original (junta as sobras na última, ou divide a frase)."""
    lines = [s.strip() for s in lines if s.strip()]
    if n <= 0 or len(lines) == n:
        return lines
    if len(lines) > n:
        return lines[: n - 1] + ["".join(lines[n - 1:])]
    text = "".join(lines)
    if not text:
        return lines
    out, start = [], 0
    for i in range(n):
        end = round(len(text) * (i + 1) / n)
        out.append(text[start:end])
        start = end
    return [s for s in out if s] or [text]


def verify(original: Image.Image, edited: Image.Image, expected: list[str]) -> dict:
    def small(im):
        w, h = claude_size(*im.size, max_edge=1600, max_tokens=2400)
        return im.resize((w, h), Image.LANCZOS)
    txt = ("A primeira imagem é a thumbnail original; a segunda é a versão editada, em que só o texto deveria ter "
           f"virado chinês. Texto chinês esperado, linha por linha: {json.dumps(expected, ensure_ascii=False)}. "
           "Confira a segunda imagem com rigor.")
    return claude_json([image_block(small(original)), image_block(small(edited)), {"type": "text", "text": txt}],
                       VERIFY_SCHEMA, effort="medium")


def verify_passes(v: dict | None) -> bool:
    return bool(v) and v["text_ok"] and not v["old_text_left"] and v["preserved"]


# ---------------------------------------------------------------- geometria das linhas (OCR + Claude)

_OCR = None


def ocr_lines(im: Image.Image) -> list[dict]:
    """Linhas de texto detectadas pelo RapidOCR: quadrilátero girado (pega a inclinação) e texto lido."""
    global _OCR
    try:
        if _OCR is None:
            from rapidocr_onnxruntime import RapidOCR
            _OCR = RapidOCR()
        res, _ = _OCR(np.array(im))
    except Exception as e:  # noqa: BLE001
        log(f"OCR indisponível: {e}")
        return []
    out = []
    for box, txt, conf in res or []:
        q = np.array(box, dtype=float)
        out.append({"quad": q, "text": txt, "conf": float(conf)})
    return out


def quad_from_box(box, angle_deg: float) -> np.ndarray:
    x0, y0, x1, y1 = box
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    a = math.radians(-angle_deg)  # y para baixo
    w, h = x1 - x0, y1 - y0
    if abs(angle_deg) > 1:  # a caixa reta envolve a linha girada: tira a parte da inclinação
        ca, sa = abs(math.cos(a)), abs(math.sin(a))
        den = ca * ca - sa * sa
        if den > 0.2:
            w, h = (w * ca - h * sa) / den, (h * ca - w * sa) / den
            h = max(h, (y1 - y0) * 0.4)
    pts = np.array([[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]])
    rot = np.array([[math.cos(a), -math.sin(a)], [math.sin(a), math.cos(a)]])
    return pts @ rot.T + [cx, cy]


def norm_txt(s: str) -> str:
    import unicodedata
    s = unicodedata.normalize("NFKD", s.upper())
    return "".join(c for c in s if c.isalnum())


def match_geometry(blocks: list[dict], ocr: list[dict]) -> list[dict]:
    """Para cada linha a traduzir, usa o quadrilátero do OCR que bate com a caixa do Claude (mais preciso)."""
    lines = []
    used = set()
    for b in blocks:
        if not b["translate"]:
            continue
        x0, y0, x1, y1 = b["box"]
        best, best_score = None, 0.0
        for i, o in enumerate(ocr):
            if i in used:
                continue
            qx0, qy0 = o["quad"].min(axis=0)
            qx1, qy1 = o["quad"].max(axis=0)
            ix = max(0, min(x1, qx1) - max(x0, qx0))
            iy = max(0, min(y1, qy1) - max(y0, qy0))
            inter = ix * iy
            union = (x1 - x0) * (y1 - y0) + (qx1 - qx0) * (qy1 - qy0) - inter
            iou = inter / union if union > 0 else 0
            a, t = norm_txt(b["text"]), norm_txt(o["text"])
            sim = len(set(a) & set(t)) / max(1, len(set(a) | set(t)))
            score = iou * 0.7 + sim * 0.3
            if score > best_score:
                best, best_score = i, score
        # O OCR às vezes parte uma linha em palavras ("ESSE" + "CARA" + "É"): junta todas as que caem na caixa
        pad_x, pad_y = (x1 - x0) * 0.08, (y1 - y0) * 0.25
        inside = [i for i, o in enumerate(ocr) if i not in used
                  and x0 - pad_x <= o["quad"][:, 0].mean() <= x1 + pad_x
                  and y0 - pad_y <= o["quad"][:, 1].mean() <= y1 + pad_y]
        if len(inside) > 1:
            import cv2
            pts = np.concatenate([ocr[i]["quad"] for i in inside]).astype(np.float32)
            used.update(inside)
            q = order_quad(cv2.boxPoints(cv2.minAreaRect(pts)).astype(float))
            src = "ocr"
            if abs(b.get("angle") or 0) < 3:
                # linha reta: estende até as pontas da caixa do Claude (o OCR costuma perder letras soltas, como "É")
                qx0, qy0 = q.min(axis=0)
                qx1, qy1 = q.max(axis=0)
                cap = (qx1 - qx0) * 0.25  # caixa folgada não pode esticar demais a linha
                ex0, ex1 = max(min(qx0, x0), qx0 - cap), min(max(qx1, x1), qx1 + cap)
                q = np.array([[ex0, qy0], [ex1, qy0], [ex1, qy1], [ex0, qy1]], float)
        elif best is not None and best_score > 0.3:
            used.add(best)
            q = order_quad(ocr[best]["quad"])
            src = "ocr"
        else:
            q = quad_from_box(b["box"], b.get("angle") or 0)
            src = "claude"
        lines.append({"text": b["text"], "quad": q, "dominant": b.get("dominant", False), "geom": src})
    return lines


def order_quad(q: np.ndarray) -> np.ndarray:
    """Ordena os cantos: topo-esq, topo-dir, base-dir, base-esq."""
    c = q.mean(axis=0)
    ang = np.arctan2(q[:, 1] - c[1], q[:, 0] - c[0])
    q = q[np.argsort(ang)]  # começa no canto de ângulo mais negativo (topo-esq em y para baixo)
    s = q.sum(axis=1)
    k = int(np.argmin(s))
    return np.roll(q, -k, axis=0)


def quad_metrics(q: np.ndarray) -> dict:
    tl, tr, br, bl = q
    w = (np.linalg.norm(tr - tl) + np.linalg.norm(br - bl)) / 2
    h = (np.linalg.norm(bl - tl) + np.linalg.norm(br - tr)) / 2
    ang = math.degrees(math.atan2(-(tr[1] - tl[1]), tr[0] - tl[0]))  # positivo = sobe para a direita
    return {"w": w, "h": h, "angle": ang, "center": q.mean(axis=0), "left": (tl + bl) / 2, "right": (tr + br) / 2}


def scale_lines(lines: list[dict], sx: float, sy: float) -> list[dict]:
    return [{**ln, "quad": ln["quad"] * [sx, sy]} for ln in lines]


# ---------------------------------------------------------------- máscara do texto original

def hex_rgb(s: str, default=(255, 255, 255)) -> tuple[int, int, int]:
    s = (s or "").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    try:
        return tuple(int(s[i:i + 2], 16) for i in (0, 2, 4))
    except ValueError:
        return default


def quad_mask(size, quads, grow: float = 0.0) -> np.ndarray:
    """Máscara (uint8) dos quadriláteros, aumentados em `grow` × altura da linha."""
    m = Image.new("L", size, 0)
    d = ImageDraw.Draw(m)
    for q in quads:
        met = quad_metrics(q)
        c = met["center"]
        g = met["h"] * grow
        ex = q - c
        nx = ex / (np.linalg.norm(ex, axis=1, keepdims=True) + 1e-6)
        qq = q + nx * g
        d.polygon([tuple(p) for p in qq], fill=255)
    return np.array(m)


def text_mask(im: Image.Image, lines: list[dict], fill_rgb, keep_boxes=(), outline_rgb=None) -> np.ndarray:
    """Pixels das letras originais (cor das letras + contorno e sombra em volta).

    A busca vai um pouco além da caixa de cada linha (acentos como o de "É" ficam fora dela), mas nunca entra
    nos textos que devem ficar (nomes, logos), em `keep_boxes`.
    """
    import cv2
    arr = np.asarray(im).astype(np.int16)
    region = quad_mask(im.size, [ln["quad"] for ln in lines], grow=0.45) > 0
    keep = np.zeros(region.shape, bool)
    for x0, y0, x1, y1 in keep_boxes:
        keep[max(0, int(y0) - 4):int(y1) + 4, max(0, int(x0) - 4):int(x1) + 4] = True
    region &= ~keep
    dist = np.abs(arr - np.array(fill_rgb, dtype=np.int16)).sum(axis=2)
    letters = (dist < 110) & region
    outline = None
    if outline_rgb is not None:
        outline = np.abs(arr - np.array(outline_rgb, dtype=np.int16)).sum(axis=2) < 120
    mask = np.zeros(region.shape, np.uint8)
    for ln in lines:
        h = quad_metrics(ln["quad"])["h"]
        one = (quad_mask(im.size, [ln["quad"]], grow=0.45) > 0) & letters
        k = max(3, int(h * 0.16)) | 1
        grown = cv2.dilate(one.astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
        if outline is not None:
            # contorno grosso: pega também os pixels da cor do contorno colados nas letras, senão sobra um "fantasma"
            near = cv2.dilate(one.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * k + 1, 2 * k + 1))) > 0
            ring = (outline & near & region).astype(np.uint8) * 255
            grown = np.maximum(grown, cv2.dilate(ring, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))))
        mask = np.maximum(mask, grown)
    tight = quad_mask(im.size, [ln["quad"] for ln in lines], grow=0.55)
    tight[keep] = 0
    return np.minimum(mask, tight)


def inpaint(im: Image.Image, mask: np.ndarray) -> Image.Image:
    """Apaga o texto: preenche a máscara com o fundo em volta (em escala menor, para manchas suaves)."""
    import cv2
    arr = np.asarray(im)
    h, w = mask.shape
    f = 0.5 if max(w, h) > 1000 else 1.0
    small = cv2.resize(arr, (int(w * f), int(h * f)), interpolation=cv2.INTER_AREA)
    sm = cv2.resize(mask, (int(w * f), int(h * f)), interpolation=cv2.INTER_NEAREST)
    filled = cv2.inpaint(small, sm, max(3, int(12 * f)), cv2.INPAINT_TELEA)
    big = cv2.resize(filled, (w, h), interpolation=cv2.INTER_CUBIC)
    soft = cv2.GaussianBlur(mask, (0, 0), 2).astype(np.float32)[..., None] / 255.0
    out = arr * (1 - soft) + big * soft
    return Image.fromarray(out.clip(0, 255).astype(np.uint8))


# ---------------------------------------------------------------- texto chinês

def font_path(name: str) -> Path:
    fname, url = FONTS.get(name) or FONTS["noto"]
    p = FONT_DIR / fname
    if p.exists():
        return p
    FONT_DIR.mkdir(parents=True, exist_ok=True)
    log(f"Baixando a fonte {fname}…")
    data = http_get(url, timeout=120)
    if url.endswith(".zip"):
        import zipfile
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            p.write_bytes(z.read(fname))
    else:
        p.write_bytes(data)
    return p


def draw_line(canvas: Image.Image, text: str, quad: np.ndarray, style: dict, font_file: Path,
              grow_max: float, italic_shear: float) -> tuple[float, float]:
    """Escreve uma linha no lugar do quadrilátero: mesma inclinação, alinhamento e área parecida.

    Devolve (tamanho da fonte, largura final) para conferir a hierarquia entre as linhas.
    """
    met = quad_metrics(quad)
    w, h = met["w"], met["h"]
    probe = ImageFont.truetype(str(font_file), 200)
    l, t, r, b = probe.getbbox(text)
    tw, th = (r - l) / 200, (b - t) / 200  # por unidade de tamanho
    # altura das letras chinesas (com o contorno) ≈ altura das maiúsculas originais; linhas empilhadas
    # costumam quase se encostar, então só cresce além disso até grow_max se sobrar largura
    size = h * 1.0 / max(th + 0.17, 0.5)
    size = min(size * grow_max, w * 1.04 / max(tw, 0.1)) if tw * size < w * 1.04 else w * 1.04 / max(tw, 0.1)
    size = max(size, h * 0.55 / max(th, 0.5))  # não encolher demais
    size = int(size)
    font = ImageFont.truetype(str(font_file), size)
    l, t, r, b = font.getbbox(text)
    stroke = max(2, round(size * 0.085)) if style.get("outline") else 0
    pad = stroke * 2 + int(size * 0.3)
    W, H = int(r - l + pad * 2), int(b - t + pad * 2)
    fill = hex_rgb(style.get("fill"), (255, 255, 255)) + (255,)
    outline = hex_rgb(style.get("outline"), (0, 0, 0)) + (255,)
    org = (pad - l, pad - t)

    layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    if style.get("shadow", True):
        sh = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        off = max(2, round(size * 0.05))
        ImageDraw.Draw(sh).text((org[0] + off, org[1] + off), text, font=font, fill=(0, 0, 0, 200),
                                stroke_width=stroke, stroke_fill=(0, 0, 0, 200))
        sh = sh.filter(ImageFilter.GaussianBlur(max(1, size * 0.03)))
        layer = Image.alpha_composite(layer, sh)
    txt = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(txt).text(org, text, font=font, fill=fill, stroke_width=stroke, stroke_fill=outline)
    layer = Image.alpha_composite(layer, txt)
    if italic_shear:
        k = italic_shear
        extra = int(H * k)
        layer = layer.transform((W + extra, H), Image.AFFINE, (1, k, -extra, 0, 1, 0), Image.BICUBIC)
        W += extra

    # ponto de encaixe (no texto e no quadrilátero) conforme o alinhamento original
    align = style.get("align") or "left"
    text_h_mid = H / 2
    anchor_layer = {"left": (pad - stroke, text_h_mid), "right": (W - pad + stroke, text_h_mid)}.get(align, (W / 2, text_h_mid))
    anchor_img = {"left": met["left"], "right": met["right"]}.get(align, met["center"])
    # gira em volta do ponto de encaixe
    S = int(math.hypot(W, H) * 2) + 4
    big = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    big.paste(layer, (int(S / 2 - anchor_layer[0]), int(S / 2 - anchor_layer[1])), layer)
    big = big.rotate(met["angle"], resample=Image.BICUBIC, center=(S / 2, S / 2))
    canvas.alpha_composite(big, (int(round(anchor_img[0] - S / 2)), int(round(anchor_img[1] - S / 2))))
    return size, W


def render_local(im: Image.Image, lines: list[dict], zh_lines: list[str], style: dict, font_name: str,
                 keep_boxes=()) -> Image.Image:
    fill = hex_rgb(style.get("fill"), (255, 255, 255))
    outline = hex_rgb(style["outline"]) if str(style.get("outline") or "").startswith("#") else None
    mask = text_mask(im, lines, fill, keep_boxes, outline)
    clean = inpaint(im, mask)
    canvas = clean.convert("RGBA")
    ff = font_path(font_name)
    shear = 0.0
    if style.get("italic") and font_name != "smiley":  # a Smiley Sans já é inclinada
        shear = 0.16
    # a linha dominante pode crescer mais; as outras ficam parecidas com o original
    for ln, zh in zip(lines, zh_lines):
        draw_line(canvas, zh, ln["quad"], style, ff, grow_max=1.0, italic_shear=shear)
    return canvas.convert("RGB")


# ---------------------------------------------------------------- Gemini

GEMINI_PROMPT = """Edite a imagem original substituindo exclusivamente o texto indicado por sua tradução em chinês simplificado.

Substituições (linha por linha, na mesma posição):
{pairs}

Respeite rigorosamente a posição, o tamanho relativo, a hierarquia, o alinhamento, a inclinação e o estilo tipográfico do texto original.
Reproduza o estilo visual da tipografia existente: {style}.
Os caracteres chineses devem ser grandes, legíveis, equilibrados e ocupar uma área equivalente à do texto original; nenhum caractere pode ficar cortado.
Remova completamente o texto original e reconstrua o fundo atrás dele quando necessário.
Preserve integralmente todos os elementos que não foram solicitados para alteração.
Não recrie a imagem inteira, não substitua personagens, não altere rostos, logos, roupas, fundos, cores, enquadramento ou efeitos.
Não traduza nomes próprios, logos ou marcas ({keep}).
Não adicione nenhum texto além da tradução solicitada. Sem marca d'água, sem bordas."""


def gemini_aspect(w: int, h: int) -> str:
    options = {"1:1": 1, "4:3": 4 / 3, "3:4": 3 / 4, "16:9": 16 / 9, "9:16": 9 / 16, "3:2": 3 / 2, "2:3": 2 / 3,
               "5:4": 5 / 4, "4:5": 4 / 5, "21:9": 21 / 9}
    r = w / h
    return min(options, key=lambda k: abs(math.log(options[k] / r)))


def gemini_edit(im: Image.Image, analysis: dict, zh_lines: list[str]) -> Image.Image:
    from google import genai
    client = genai.Client(api_key=os.environ["GEMINI_API_KEY"])
    blocks = [b for b in analysis["blocks"] if b["translate"]]
    pairs = "\n".join(f'- "{b["text"]}" -> "{zh}"' + (" (linha dominante, maior destaque)" if b.get("dominant") else "")
                      for b, zh in zip(blocks, zh_lines))
    st = analysis.get("style") or {}
    style = (f"letras {st.get('fill') or 'brancas'}" + (f", contorno grosso {st['outline']}" if st.get("outline") else "")
             + (", sombra escura" if st.get("shadow") else "") + (", tipografia pesada e inclinada" if st.get("italic") else ", tipografia pesada")
             + ", forte contraste com o fundo")
    keep = ", ".join(f'"{b["text"]}"' for b in analysis["blocks"] if not b["translate"]) or "nenhum"
    prompt = GEMINI_PROMPT.format(pairs=pairs, style=style, keep=keep)
    buf = io.BytesIO()
    im.save(buf, "PNG")
    data = None
    try:
        it = client.interactions.create(
            model=GEMINI_MODEL,
            input=[{"type": "text", "text": prompt},
                   {"type": "image", "data": base64.b64encode(buf.getvalue()).decode(), "mime_type": "image/png"}],
            response_format={"type": "image", "mime_type": "image/png", "aspect_ratio": gemini_aspect(*im.size),
                             "image_size": "2K"},
        )
        data = base64.b64decode(it.output_image.data)
    except AttributeError:
        from google.genai import types
        resp = client.models.generate_content(
            model=GEMINI_MODEL, contents=[prompt, im],
            config=types.GenerateContentConfig(response_modalities=["IMAGE"], image_config=types.ImageConfig(
                aspect_ratio=gemini_aspect(*im.size), image_size="2K")))
        for part in resp.candidates[0].content.parts:
            if getattr(part, "inline_data", None) and part.inline_data.data:
                data = part.inline_data.data
                break
    if not data:
        raise RuntimeError("O Gemini não devolveu imagem.")
    return Image.open(io.BytesIO(data)).convert("RGB")


def composite_ai(base: Image.Image, ai: Image.Image, lines: list[dict], fill_rgb=(255, 255, 255),
                 keep_boxes=()) -> tuple[Image.Image, float]:
    """Cola a versão do Gemini só na área do texto; fora dela fica a original, pixel por pixel.

    A área colada = onde estava o texto antigo + onde está o texto novo (letras grossas na cor do texto,
    com contorno e sombra), sempre perto das linhas originais. Mudanças pequenas que o Gemini fez em outros
    lugares (letrinhas de camiseta, rosto, logo) ficam de fora.
    Devolve a imagem e a diferença média fora dessa vizinhança (alta = o Gemini mexeu no enquadramento).
    """
    import cv2
    ai = ai.resize(base.size, Image.LANCZOS)
    a = np.asarray(base).astype(np.float32)
    b = np.asarray(ai).astype(np.float32)
    quads = [ln["quad"] for ln in lines]
    hs = [quad_metrics(q)["h"] for q in quads]
    hmin, hmax = min(hs), max(hs)
    allowed = quad_mask(base.size, quads, grow=0.9) > 0
    for x0, y0, x1, y1 in keep_boxes:
        allowed[max(0, int(y0)):int(y1), max(0, int(x0)):int(x1)] = False
    diff = np.abs(a - b).mean(axis=2)
    outside = float(diff[~allowed].mean()) if (~allowed).any() else 0.0

    ell = lambda k: cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (int(k) | 1, int(k) | 1))
    old = text_mask(base, lines, fill_rgb, keep_boxes) > 0
    near = np.abs(b - np.array(fill_rgb, np.float32)).sum(axis=2) < 120
    new = ((near & allowed).astype(np.uint8) * 255)
    new = cv2.morphologyEx(new, cv2.MORPH_OPEN, ell(max(3, hmin * 0.06)))  # só traços grossos (letras grandes)
    new = cv2.dilate(new, ell(max(5, hmax * 0.12)))  # inclui contorno e sombra
    changed = cv2.dilate(((diff > 24) & (old | (new > 0))).astype(np.uint8) * 255, ell(max(3, hmin * 0.04)))
    mask = np.where(allowed, np.maximum(np.maximum(old.astype(np.uint8) * 255, new), changed), 0).astype(np.uint8)
    soft = cv2.GaussianBlur(mask, (0, 0), max(1.5, hmin * 0.02)).astype(np.float32)[..., None] / 255.0
    out = a * (1 - soft) + b * soft
    return Image.fromarray(out.clip(0, 255).astype(np.uint8)), outside


# ---------------------------------------------------------------- processamento de um pedido

def process(job: dict) -> None:
    jid = job["id"]
    set_job(jid, f"{jid} working", status="working", step="Lendo a thumb", error=None, log_url=RUN_URL)
    original = load_source(job)
    out_w, out_h = output_size(*original.size)
    base = original.resize((out_w, out_h), Image.LANCZOS) if original.size != (out_w, out_h) else original
    files: dict[str, bytes] = {}
    src = job.get("source") or {}
    if not src.get("path"):  # thumb do YouTube: guarda a original ao lado do resultado
        src_rel = f"thumbs/in/{jid}.png"
        files[src_rel] = png_bytes(original)
        src = {**src, "path": src_rel}

    # 1. tradução (reaproveita a análise quando o pedido é "gerar de novo com outra opção")
    analysis = job.get("analysis")
    if analysis and analysis.get("coords") == "norm1000":
        # resposta colada do app do Claude (modo manual, sem chave): caixas em escala 0-1000
        analysis = normalize_manual(analysis, original)
    if not analysis or job.get("reanalyze"):
        if not os.environ.get("ANTHROPIC_API_KEY"):
            raise RuntimeError("Falta a chave da Anthropic (secret ANTHROPIC_API_KEY). Sem ela, use o modo manual: "
                               "Copiar pedido, colar no app do Claude e colar a resposta de volta.")
        set_job(jid, f"{jid} analisando", step="Escolhendo a tradução")
        analysis = analyze(original, job)
        if analysis["ambiguous"] and not job.get("target_text"):
            set_job(jid, f"{jid} pergunta", files=files, status="question", step=None, source=src, analysis=analysis,
                    question={"text": analysis["question"] or "Qual texto devo traduzir?", "options": analysis["options"]})
            return
    blocks_tr = [b for b in analysis["blocks"] if b["translate"]]
    if not blocks_tr:
        raise RuntimeError("Não achei texto para traduzir nesta thumb.")
    if job.get("custom_lines"):
        zh_lines = fit_lines(list(job["custom_lines"]), len(blocks_tr))
        choice = -1
    else:
        choice = min(max(int(job.get("choice") or 0), 0), len(analysis["translations"]) - 1)
        zh_lines = analysis["translations"][choice]["lines"]

    # 2. geometria das linhas (OCR + Claude), na resolução final
    geom = match_geometry(analysis["blocks"], ocr_lines(original))
    lines = scale_lines(geom, out_w / original.width, out_h / original.height)
    style = analysis.get("style") or {}
    font_name = job.get("font") or "noto"

    sx, sy = out_w / original.width, out_h / original.height
    keep_boxes = [[b["box"][0] * sx, b["box"][1] * sy, b["box"][2] * sx, b["box"][3] * sy]
                  for b in analysis["blocks"] if not b["translate"]]

    editor = job.get("editor") or "auto"
    # o Gemini precisa da conferência do Claude; sem a chave da Anthropic vai direto para o editor próprio
    use_ai = editor in ("auto", "ai") and bool(os.environ.get("GEMINI_API_KEY")) and bool(os.environ.get("ANTHROPIC_API_KEY"))
    result_img, used, check, notes = None, "", None, []
    if editor == "ai" and not os.environ.get("GEMINI_API_KEY"):
        notes.append("O Gemini não está configurado (secret GEMINI_API_KEY); usei o editor próprio.")
    if use_ai:
        for attempt in range(2):
            set_job(jid, f"{jid} gemini", step="Editando a imagem com o Gemini" + (" (2ª tentativa)" if attempt else ""))
            try:
                ai = gemini_edit(original, analysis, zh_lines)
                comp, outside = composite_ai(base, ai, lines, hex_rgb(style.get("fill")), keep_boxes)
                log(f"Gemini: diferença fora do texto = {outside:.1f}")
                cand = comp if outside < 14 else ai.resize((out_w, out_h), Image.LANCZOS)
                set_job(jid, f"{jid} conferindo", step="Conferindo o resultado")
                check = verify(base, cand, zh_lines)
                log(f"Conferência: {check}")
                if verify_passes(check):
                    result_img, used = cand, ("gemini" if outside < 14 else "gemini-inteira")
                    break
                notes.append(f"Gemini, tentativa {attempt + 1}: {check['note']}")
            except Exception as e:  # noqa: BLE001
                log(f"Gemini falhou: {e}")
                notes.append(f"Gemini, tentativa {attempt + 1}: {str(e)[:200]}")
    if result_img is None:
        set_job(jid, f"{jid} editor próprio", step="Trocando o texto (editor próprio)")
        result_img = render_local(base, lines, zh_lines, style, font_name, keep_boxes)
        used = "local"
        try:
            if os.environ.get("ANTHROPIC_API_KEY"):
                set_job(jid, f"{jid} conferindo", step="Conferindo o resultado")
                check = verify(base, result_img, zh_lines)
        except Exception as e:  # noqa: BLE001
            log(f"Conferência falhou: {e}")
            check = None

    out_rel = f"{OUT_REL}/{jid}.png"
    files[out_rel] = png_bytes(result_img)
    result = {
        "image": out_rel, "width": out_w, "height": out_h, "editor": used, "font": font_name,
        "lines": zh_lines, "choice": choice, "source_phrase": analysis["source_phrase"],
        "check": check, "notes": notes, "at": now_iso(),
    }
    set_job(jid, f"{jid} pronto", files=files, status="done", step=None, source=src, analysis=analysis,
            result=result, reanalyze=False, version=int(job.get("version") or 0) + 1)


def main() -> int:
    data = load_jobs()
    todo = [j for j in data["items"] if j.get("status") == "new"]
    if not todo:
        log("Nada para traduzir.")
        return 0
    for j in todo:
        log(f"== {j['id']}")
        try:
            process(j)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            set_job(j["id"], f"{j['id']} erro", status="error", step=None, error=str(e)[:500], log_url=RUN_URL)
    return 0


if __name__ == "__main__":
    sys.exit(main())
