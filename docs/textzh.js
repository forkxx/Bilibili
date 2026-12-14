"use strict";
// Aba Texto da tela "Revisar e subir": "Sugerir em chinês". Cria um pedido em textos/jobs.json (ligado ao vídeo por
// item_id); o workflow "Títulos em chinês" (worker/text_zh.py) pede ao Claude 3 títulos, descrição e tags no estilo
// da Bilibili. Nada muda no formulário até clicar em Usar; "Voltar ao original" desfaz.
// Usa gh(), state, BRANCH, editorTags()/setEditorTags(), updateCounters() e updatePreview() do app.js,
// e zhB64()/zhUnb64() do thumbzh.js.

const TZH_JOBS = "textos/jobs.json";
const tzh = { jobs: [], sha: null, timer: null, itemId: null, sending: false, orig: null };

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
  go.lastElementChild.textContent = j?.result || j?.status === "error" ? "Sugerir de novo" : "Sugerir em chinês";
  let html = "";
  if (tzh.sending) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> Enviando o pedido…</p>`;
  else if (busy) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> Escrevendo as sugestões… (cerca de 1 minuto; pode fechar esta tela)</p>`;
  else if (j?.status === "error") html = errorHtml(j.error, j.log_url);
  const r = j?.result;
  if (r && !busy) {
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

/** Chamado pelo app.js ao abrir a tela de revisão. */
async function tzhOnOpen(it) {
  tzh.itemId = it.id;
  tzh.orig = null;
  clearTimeout(tzh.timer);
  document.getElementById("ed-tzh-hint").value = "";
  tzhRender();
  try { await tzhLoad(); } catch (_) { return; }
  if (state.editing?.id !== it.id) return;
  tzhRender();
  tzhPoll();
}

(function tzhInit() {
  const go = document.getElementById("ed-tzh-go");
  if (!go) return;
  go.addEventListener("click", () => tzhStart());
  document.getElementById("ed-tzh-status").addEventListener("click", (ev) => {
    const r = tzhJob()?.result;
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
    if (tzhJob()?.result) tzhRender();
  }));
})();
