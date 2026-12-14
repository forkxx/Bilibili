"""Sugere título, descrição e tags em chinês simplificado para um vídeo da fila, no estilo da Bilibili.

Arquivo de controle: textos/jobs.json (editado pelo site, aba Texto da tela "Revisar e subir para a Bilibili").

Por pedido ("job", campo "status"):
  new      -> o worker pede as sugestões ao Claude
  working  -> em andamento
  done     -> pronto: "result" tem 3 opções de título, a descrição, as tags e a explicação
  error    -> falhou (veja "error")

A Bilibili não traduz títulos para o público chinês: quem usa o app em chinês simplificado (o padrão na China)
vê o título exatamente como foi enviado. A tradução automática dela só aparece para quem põe o app em inglês ou
chinês tradicional. Por isso o título precisa ir em chinês.

Precisa do secret ANTHROPIC_API_KEY (o mesmo das Thumbs em chinês). Modelo: variável CLAUDE_MODEL.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JOBS_REL = "textos/jobs.json"
JOBS_PATH = ROOT / JOBS_REL
BRANCH = os.environ.get("BRANCH", "main")
PUSH = os.environ.get("NO_PUSH") != "1"
RUN_URL = os.environ.get("RUN_URL", "")
CLAUDE_MODEL = os.environ.get("CLAUDE_MODEL") or "claude-opus-5-5"
KEEP_JOBS = 200  # pedidos antigos além disso saem do arquivo

TITLE_MAX = 80
DESC_MAX = 2000
TAG_MAX = 20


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


def update_job(job_id: str, fn, message: str) -> dict | None:
    """Aplica fn(job) na versão mais nova de textos/jobs.json e faz push (sempre parte do estado remoto)."""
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
        data["items"] = data["items"][-KEEP_JOBS:]
        write_jobs(data)
        if not PUSH:
            return job
        git("add", JOBS_REL)
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return job
        git("commit", "--quiet", "-m", f"textos: {message}")
        r = git("push", "--quiet", "origin", "HEAD:" + BRANCH, check=False)
        if r.returncode == 0:
            return job
        log(f"push falhou (tentativa {attempt + 1}): {r.stderr.strip()}")
        time.sleep(2 + attempt * 3)
    raise RuntimeError("Não consegui gravar textos/jobs.json no repositório")


def set_job(job_id: str, message: str, **fields):
    return update_job(job_id, lambda j: j.update(fields), message)


# ---------------------------------------------------------------- Claude

RULES = f"""Você é um uploader chinês experiente da Bilibili (B站), do nicho de jogos de estratégia em tempo real (RTS):
Warcraft III (魔兽争霸3 / War3), StarCraft (星际争霸), Age of Empires (帝国时代), DotA 1 e parecidos.
Um criador brasileiro reposta os vídeos do YouTube dele na Bilibili e precisa de título, descrição e tags em
chinês simplificado que pareçam escritos por um nativo e atraiam o público chinês.

Título (até {TITLE_MAX} caracteres, quanto mais curto e direto melhor; 20 a 40 caracteres é o ideal):
- Comece com o nome do jogo entre 【】 quando o vídeo for de um jogo conhecido. Use o nome que o público chinês
  usa: 【War3】 ou 【魔兽争霸3】, 【星际争霸2】, 【帝国时代2】, 【DotA】. Nomes de raças/heróis/unidades no jeito
  chinês (人族, 兽族, 暗夜精灵/暗夜, 不死族/亡灵, 剑圣, 恶魔猎手, 大法师…).
- Mantenha o sentido e o gancho do título original (o que acontece no vídeo), adaptando ao jeito que o público
  chinês fala, em vez de tradução literal. Não invente fatos que não estão no título ou na descrição.
- Estilo nativo de B站: chamativo mas não falso. Pode usar ！？…, números, "神操作", "离谱", "极限翻盘", "逆天"
  quando combinar com o conteúdo. Emojis quase não são usados em títulos de jogos na Bilibili: não use.
- Nicks de jogadores e nomes próprios ficam como estão (pode explicar quem é, ex.: "巴西选手 Fulano").
  Se fizer sentido, deixe claro que é conteúdo do Brasil/estrangeiro (巴西, 外服, 国外), que atrai curiosidade.
- Dê 3 opções diferentes: 1) a recomendada, equilibrada; 2) mais chamativa/emocional; 3) mais informativa e
  sóbria (ex.: 【War3】 + jogadores + mapa/raça). Nenhuma passa de {TITLE_MAX} caracteres.

Descrição (até {DESC_MAX} caracteres):
- Em chinês, curta (2 a 5 linhas): o que acontece no vídeo, um convite natural para 点赞/投币/收藏/关注 e para
  comentar. O vídeo é do próprio autor (não é 搬运 de terceiros); se quiser, diga que também sai no canal dele do YouTube.
- Mantenha os links que estiverem na descrição original (copie exatamente).

Tags (até 10, cada uma com até {TAG_MAX} caracteres): o que o público chinês busca: nome do jogo em chinês e
abreviado (魔兽争霸3, War3), gênero (即时战略, RTS), raças/heróis citados, tipo de vídeo (游戏解说, 实况, 对战,
精彩集锦), nicks dos jogadores quando forem conhecidos.

Para cada texto em chinês, dê a tradução de volta em português do Brasil, para o criador entender o que vai
publicar. Todas as explicações em português do Brasil, curtas e sem jargão."""

SCHEMA = {
    "type": "object",
    "properties": {
        "game": {"type": "string", "description": "Jogo identificado, ou vazio se não der para saber"},
        "titles": {
            "type": "array",
            "description": "Exatamente 3 opções de título; a primeira é a recomendada",
            "items": {
                "type": "object",
                "properties": {
                    "zh": {"type": "string", "description": f"Título em chinês simplificado, até {TITLE_MAX} caracteres"},
                    "pt": {"type": "string", "description": "O que o título diz, em português"},
                    "style": {"type": "string", "description": "Estilo desta opção em 2 a 4 palavras"},
                },
                "required": ["zh", "pt", "style"],
                "additionalProperties": False,
            },
        },
        "desc_zh": {"type": "string", "description": f"Descrição em chinês, até {DESC_MAX} caracteres"},
        "desc_pt": {"type": "string", "description": "O que a descrição diz, em português"},
        "tags": {"type": "array", "items": {"type": "string"}, "description": "Até 10 tags em chinês"},
        "why": {"type": "string", "description": "Uma ou duas frases: por que o título recomendado funciona na Bilibili"},
    },
    "required": ["game", "titles", "desc_zh", "desc_pt", "tags", "why"],
    "additionalProperties": False,
}


def claude_json(prompt: str) -> dict:
    import anthropic
    client = anthropic.Anthropic()
    kw = dict(model=CLAUDE_MODEL, max_tokens=8000, system=RULES,
              messages=[{"role": "user", "content": prompt}],
              output_config={"effort": "medium", "format": {"type": "json_schema", "schema": SCHEMA}})
    try:
        # Se o modelo principal recusar por engano, a API refaz o pedido num modelo reserva
        resp = client.beta.messages.create(betas=["server-side-fallback-2026-07-01"], fallbacks="default", **kw)
    except TypeError:
        resp = client.messages.create(**kw)
    if resp.stop_reason == "refusal":
        raise RuntimeError("O Claude recusou este pedido.")
    if resp.stop_reason == "max_tokens":
        raise RuntimeError("A resposta do Claude veio cortada; tente de novo.")
    text = next(b.text for b in resp.content if b.type == "text")
    return json.loads(text)


def build_prompt(job: dict) -> str:
    parts = [
        f"Título atual (o que está no formulário): {job.get('title') or '(vazio)'}",
        f"Título original no YouTube: {job.get('yt_title') or '(igual ao atual)'}",
        f"Descrição atual:\n{(job.get('desc') or '(vazia)')[:3000]}",
    ]
    if job.get("yt_desc") and job.get("yt_desc") != job.get("desc"):
        parts.append(f"Descrição original no YouTube:\n{job['yt_desc'][:3000]}")
    if job.get("tags"):
        parts.append("Tags atuais: " + ", ".join(job["tags"]))
    if job.get("hint"):
        parts.append(f"Preferência do criador: {job['hint']}")
    parts.append("Sugira título, descrição e tags em chinês para este vídeo na Bilibili.")
    return "\n\n".join(parts)


def clean(result: dict) -> dict:
    """Garante os limites da Bilibili mesmo se o modelo passar do ponto."""
    titles = []
    for t in result.get("titles") or []:
        zh = " ".join(str(t.get("zh") or "").split())[:TITLE_MAX]
        if zh and zh not in (x["zh"] for x in titles):
            titles.append({"zh": zh, "pt": t.get("pt") or "", "style": t.get("style") or ""})
    if not titles:
        raise RuntimeError("O Claude não devolveu nenhum título.")
    tags, seen = [], set()
    for tag in result.get("tags") or []:
        tag = str(tag).strip().replace(",", " ")[:TAG_MAX]
        if tag and tag.lower() not in seen:
            seen.add(tag.lower())
            tags.append(tag)
    return {
        "game": result.get("game") or "",
        "titles": titles[:3],
        "desc_zh": (result.get("desc_zh") or "").strip()[:DESC_MAX],
        "desc_pt": result.get("desc_pt") or "",
        "tags": tags[:10],
        "why": result.get("why") or "",
        "model": CLAUDE_MODEL,
        "at": now_iso(),
    }


def process(job: dict) -> None:
    jid = job["id"]
    set_job(jid, f"{jid} working", status="working", error=None, log_url=RUN_URL)
    result = clean(claude_json(build_prompt(job)))
    set_job(jid, f"{jid} pronto", status="done", result=result)


def main() -> int:
    data = load_jobs()
    todo = [j for j in data["items"] if j.get("status") == "new"]
    if not todo:
        log("Nada para sugerir.")
        return 0
    if not os.environ.get("ANTHROPIC_API_KEY"):
        for j in todo:
            set_job(j["id"], f"{j['id']} sem chave", status="error",
                    error="Falta a chave da Anthropic: crie o secret ANTHROPIC_API_KEY no GitHub (veja o README).")
        return 0
    for j in todo:
        log(f"== {j['id']}")
        try:
            process(j)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            set_job(j["id"], f"{j['id']} erro", status="error", error=str(e)[:500], log_url=RUN_URL)
    return 0


if __name__ == "__main__":
    sys.exit(main())
