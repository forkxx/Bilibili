"use strict";
// Aba Texto da tela "Revisar e subir": "Sugerir em chinês". Cria um pedido em textos/jobs.json (ligado ao vídeo por
// item_id); o workflow "Títulos em chinês" (worker/text_zh.py) pede ao Claude 3 títulos, descrição e tags no estilo
// da Bilibili. Nada muda no formulário até clicar em Usar; "Voltar ao original" desfaz.
// Usa gh(), state, BRANCH, editorTags()/setEditorTags(), updateCounters() e updatePreview() do app.js,
// e zhB64()/zhUnb64()/parseClaudeJson() do thumbzh.js.
// Sem a chave da API (modo manual): "Copiar pedido" -> a pessoa cola no app do Claude -> cola a resposta de volta.

const TZH_JOBS = "textos/jobs.json";
const tzh = { jobs: [], sha: null, timer: null, itemId: null, sending: false, orig: null, manual: {} };

async function tzhLoad() {
  try {
    const f = await gh(`/contents/${TZH_JOBS}?ref=${BRANCH}&t=${Date.now()}`);
    tzh.jobs = JSON.parse(zhUnb64(f.content)).items || [];
    tzh.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    tzh.jobs = []; tzh.sha = "";
  }
}

async function tzhMutate(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await tzhLoad();
    const data = { items: tzh.jobs };
    fn(data);
    try {
      const body = { message, branch: BRANCH, content: zhB64(JSON.stringify(data, null, 2) + "\n") };
      if (tzh.sha) body.sha = tzh.sha;
      const res = await gh(`/contents/${TZH_JOBS}`, { method: "PUT", body: JSON.stringify(body) });
      tzh.sha = res.content.sha;
      tzh.jobs = data.items;
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

/** Sugestões a mostrar: as coladas do app do Claude nesta tela, ou as do pedido automático. */
function tzhResult() {
  const id = state.editing?.id;
  return (id && tzh.manual[id]) || tzhJob()?.result || null;
}

/** Pedido mais recente deste vídeo. */
function tzhJob() {
  const id = state.editing?.id;
  if (!id) return null;
  return [...tzh.jobs].reverse().find((j) => j.item_id === id) || null;
}

function tzhFormValues() {
  return { title: document.getElementById("ed-title").value, desc: document.getElementById("ed-desc").value, tags: editorTags() };
}

/** Guarda o que estava no formulário antes da primeira troca, para "Voltar ao original". */
function tzhRemember() {
  if (!tzh.orig) tzh.orig = tzhFormValues();
}

function tzhApply({ title, desc, tags }) {
  tzhRemember();
  if (title != null) document.getElementById("ed-title").value = title.slice(0, 80);
  if (desc != null) document.getElementById("ed-desc").value = desc.slice(0, 2000);
  if (tags) {
    const merged = [];
    for (const t of [...editorTags(), ...tags]) {
      if (!merged.some((m) => m.toLowerCase() === t.toLowerCase())) merged.push(t);
    }
    setEditorTags(merged.slice(0, 12));
  }
  updateCounters();
  updatePreview();
  tzhRender();
}

function tzhRender() {
  const box = document.getElementById("ed-tzh-status");
  if (!box || !state.editing) return;
  const j = tzhJob();
  const busy = j && (j.status === "new" || j.status === "working");
  const go = document.getElementById("ed-tzh-go");
  go.disabled = busy || tzh.sending;
  go.lastElementChild.textContent = j?.result || j?.status === "error" ? "Sugerir de novo automático (precisa da chave)" : "Sugerir automático (precisa da chave)";
  let html = "";
  if (tzh.sending) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> Enviando o pedido…</p>`;
  else if (busy) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> Escrevendo as sugestões… (cerca de 1 minuto; pode fechar esta tela)</p>`;
  else if (j?.status === "error" && !tzh.manual[state.editing.id]) html = errorHtml(j.error, j.log_url);
  const r = tzhResult();
  if (r && !(busy && !tzh.manual[state.editing.id])) {
    const cur = tzhFormValues();
    const used = (txt) => (cur.title === txt ? " (em uso)" : "");
    html += `<div class="tzh-res">
      ${r.titles.map((t, i) => `<div class="tzh-opt">
        <p class="tzh-zh" lang="zh-CN">${uiEsc(t.zh)}</p>
        <p class="muted small">${i === 0 ? "<b>Recomendado</b> · " : ""}${uiEsc(t.style)} · ${t.zh.length}/80</p>
        <p class="small">${uiEsc(t.pt)}</p>
        <button type="button" class="ghost small" data-tzh-title="${i}" ${cur.title === t.zh ? "disabled" : ""}>${icon("check")}Usar este título${used(t.zh)}</button>
      </div>`).join("")}
      ${r.why ? `<p class="small">${uiEsc(r.why)}</p>` : ""}
      ${r.desc_zh ? `<div class="tzh-opt">
        <p class="muted small"><b>Descrição</b></p>
        <p class="tzh-desc" lang="zh-CN">${uiEsc(r.desc_zh)}</p>
        <p class="small">${uiEsc(r.desc_pt)}</p>
        <button type="button" class="ghost small" data-tzh-desc ${cur.desc === r.desc_zh ? "disabled" : ""}>${icon("check")}Usar esta descrição</button>
      </div>` : ""}
      ${r.tags?.length ? `<div class="tzh-opt">
        <p class="muted small"><b>Tags</b></p>
        <p class="row wrap" style="gap:6px">${r.tags.map((t) => `<span class="tzh-tag" lang="zh-CN">${uiEsc(t)}</span>`).join("")}</p>
        <button type="button" class="ghost small" data-tzh-tags>${icon("plus")}Adicionar às tags (até 12)</button>
      </div>` : ""}
      <p class="row wrap">
        <button type="button" class="primary small" data-tzh-all>${icon("check")}Usar tudo (título recomendado)</button>
        ${tzh.orig ? `<button type="button" class="ghost small" data-tzh-undo>Voltar ao original</button>` : ""}
      </p>
    </div>`;
  } else if (tzh.orig) {
    html += `<p><button type="button" class="ghost small" data-tzh-undo>Voltar ao original</button></p>`;
  }
  box.innerHTML = html;
}

function tzhPoll() {
  clearTimeout(tzh.timer);
  const j = tzhJob();
  if (!j || !(j.status === "new" || j.status === "working")) return;
  tzh.timer = setTimeout(async () => {
    if (!state.editing || state.editing.id !== tzh.itemId) return;
    try { await tzhLoad(); } catch (_) { /* tenta na próxima */ }
    tzhRender();
    tzhPoll();
  }, 6000);
}

async function tzhStart() {
  const it = state.editing;
  if (!it) return;
  tzh.sending = true; tzhRender();
  try {
    // Pede sobre o texto original (antes de qualquer troca por chinês), senão traduziria a própria sugestão
    const base = tzh.orig || tzhFormValues();
    const job = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      item_id: it.id, created_at: new Date().toISOString(), status: "new",
      title: base.title.trim(), desc: base.desc.slice(0, 3000), tags: base.tags,
      yt_title: it.yt?.title || null, yt_desc: (it.yt?.description || "").slice(0, 3000) || null,
      url: it.url || null,
      hint: document.getElementById("ed-tzh-hint").value.trim() || null,
    };
    if (!job.title && !job.yt_title) throw new Error("Preencha o título primeiro.");
    await tzhMutate((d) => { d.items.push(job); d.items = d.items.slice(-200); }, `textos: sugerir em chinês para ${it.id}`);
    toast("Pedido enviado. As sugestões em chinês ficam prontas em cerca de 1 minuto.");
  } catch (e) {
    toast(e.message, true);
  } finally {
    tzh.sending = false;
    tzhRender();
    tzhPoll();
  }
}


// ---------------------------------------------------------------- modo manual (sem chave da API)

function tzhManualPrompt() {
  const it = state.editing;
  const base = tzh.orig || tzhFormValues();
  const ytTitle = it?.yt?.title && it.yt.title !== base.title ? it.yt.title : "";
  const ytDesc = it?.yt?.description && it.yt.description !== base.desc ? it.yt.description.slice(0, 3000) : "";
  const hint = document.getElementById("ed-tzh-hint").value.trim();
  return `Você é um uploader chinês experiente da Bilibili (B站), do nicho de jogos de estratégia em tempo real (RTS): Warcraft III (魔兽争霸3 / War3), StarCraft (星际争霸), Age of Empires (帝国时代), DotA 1 e parecidos. Um criador brasileiro reposta os vídeos do YouTube dele na Bilibili e precisa de título, descrição e tags em chinês simplificado que pareçam escritos por um nativo e atraiam o público chinês.

Título (até 80 caracteres; 20 a 40 é o ideal):
- Comece com o nome do jogo entre 【】 quando for um jogo conhecido, do jeito que o público chinês usa: 【War3】 ou 【魔兽争霸3】, 【星际争霸2】, 【帝国时代2】, 【DotA】. Raças/heróis/unidades no jeito chinês (人族, 兽族, 暗夜精灵, 不死族, 剑圣, 恶魔猎手…).
- Mantenha o sentido e o gancho do título original, adaptando ao jeito que o público chinês fala, sem tradução literal. Não invente fatos.
- Estilo nativo de B站: chamativo mas não falso (！？…, números, 神操作, 离谱, 极限翻盘, 逆天 quando combinar). Não use emojis.
- Nicks e nomes próprios ficam como estão. Se fizer sentido, deixe claro que é do Brasil (巴西, 外服).
- Dê 3 opções: 1) recomendada, equilibrada; 2) mais chamativa; 3) mais informativa e sóbria.

Descrição (curta, 2 a 5 linhas, em chinês): o que acontece no vídeo e um convite natural para 点赞/投币/收藏/关注 e comentar. O vídeo é do próprio autor (não é 搬运). Mantenha os links da descrição original exatamente.

Tags: até 10, cada uma com até 20 caracteres, do jeito que o público chinês busca (nome do jogo em chinês e abreviado, 即时战略, raças/heróis, 游戏解说, 对战, 精彩集锦, nicks conhecidos).

Vídeo:
Título: ${base.title || "(vazio)"}
${ytTitle ? `Título original no YouTube: ${ytTitle}\n` : ""}Descrição:
${(base.desc || "(vazia)").slice(0, 3000)}
${ytDesc ? `Descrição original no YouTube:\n${ytDesc}\n` : ""}${base.tags.length ? `Tags atuais: ${base.tags.join(", ")}\n` : ""}${hint ? `Preferência do criador: ${hint}\n` : ""}
Responda SÓ com um bloco JSON neste formato (traduções e explicação em português do Brasil):
{"titles": [{"zh": "título em chinês", "pt": "o que diz, em português", "style": "estilo em 2 a 4 palavras"}], "desc_zh": "descrição em chinês", "desc_pt": "o que a descrição diz", "tags": ["tag1", "tag2"], "why": "por que o título recomendado funciona na Bilibili"}`;
}

/** Mesmas regras do worker/text_zh.py: limites da Bilibili e sem repetidos. */
function tzhClean(r) {
  const titles = [];
  for (const t of r.titles || []) {
    const zh = String(t?.zh || "").split(/\s+/).join(" ").trim().slice(0, 80);
    if (zh && !titles.some((x) => x.zh === zh)) titles.push({ zh, pt: t.pt || "", style: t.style || "" });
  }
  if (!titles.length) throw new Error("A resposta não tem nenhum título (titles).");
  const tags = [];
  for (let t of r.tags || []) {
    t = String(t).trim().replace(/,/g, " ").slice(0, 20);
    if (t && !tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
  }
  return { titles: titles.slice(0, 3), desc_zh: String(r.desc_zh || "").trim().slice(0, 2000), desc_pt: r.desc_pt || "",
    tags: tags.slice(0, 10), why: r.why || "" };
}

async function tzhCopyPrompt() {
  const text = tzhManualPrompt();
  const box = document.getElementById("ed-tzh-prompt");
  box.value = text;
  try {
    await navigator.clipboard.writeText(text);
    box.classList.add("hidden");
    toast("Pedido copiado. Cole no app do Claude.");
  } catch (_) {
    box.classList.remove("hidden");
    box.select();
    toast("Não consegui copiar sozinho: selecione o texto abaixo e copie.", true);
  }
}

function tzhUseAnswer() {
  try {
    const r = tzhClean(parseClaudeJson(document.getElementById("ed-tzh-answer").value));
    tzh.manual[state.editing.id] = r;
    document.getElementById("ed-tzh-answer").value = "";
    tzhRender();
    toast("Sugestões prontas. Escolha o que usar.");
  } catch (e) {
    toast(e.message, true);
  }
}

/** Chamado pelo app.js ao abrir a tela de revisão. */
async function tzhOnOpen(it) {
  tzh.itemId = it.id;
  tzh.orig = null;
  clearTimeout(tzh.timer);
  document.getElementById("ed-tzh").open = false; // começa recolhido; abre ao tocar no título
  document.getElementById("ed-tzh-hint").value = "";
  document.getElementById("ed-tzh-answer").value = "";
  document.getElementById("ed-tzh-prompt").classList.add("hidden");
  tzhRender();
  try { await tzhLoad(); } catch (_) { return; }
  if (state.editing?.id !== it.id) return;
  tzhRender();
  tzhPoll();
}

(function tzhInit() {
  const go = document.getElementById("ed-tzh-go");
  if (!go) return;
  go.addEventListener("click", () => { delete tzh.manual[state.editing?.id]; tzhStart(); });
  document.getElementById("ed-tzh-copy").addEventListener("click", tzhCopyPrompt);
  document.getElementById("ed-tzh-use").addEventListener("click", tzhUseAnswer);
  document.getElementById("ed-tzh-status").addEventListener("click", (ev) => {
    const r = tzhResult();
    const b = ev.target.closest("button");
    if (!b) return;
    if (b.hasAttribute("data-tzh-undo")) {
      const o = tzh.orig;
      if (!o) return;
      document.getElementById("ed-title").value = o.title;
      document.getElementById("ed-desc").value = o.desc;
      setEditorTags(o.tags);
      tzh.orig = null;
      updateCounters(); updatePreview(); tzhRender();
      return;
    }
    if (!r) return;
    if (b.dataset.tzhTitle != null) tzhApply({ title: r.titles[Number(b.dataset.tzhTitle)].zh });
    else if (b.hasAttribute("data-tzh-desc")) tzhApply({ desc: r.desc_zh });
    else if (b.hasAttribute("data-tzh-tags")) tzhApply({ tags: r.tags });
    else if (b.hasAttribute("data-tzh-all")) tzhApply({ title: r.titles[0].zh, desc: r.desc_zh || null, tags: r.tags });
  });
  // Ao editar o título/descrição à mão, atualiza os botões "em uso"
  ["ed-title", "ed-desc"].forEach((id) => document.getElementById(id).addEventListener("input", () => {
    if (tzhResult()) tzhRender();
  }));
})();
