"use strict";
// Aba Thumb da tela "Revisar e subir": opção "Traduzida para chinês". Cria um pedido em thumbs/jobs.json
// (o mesmo da página Thumbs 中文, ligado ao vídeo por item_id), acompanha até ficar pronto e, ao salvar,
// a capa do envio passa a ser a imagem pronta (thumbs/out/<id>.png). Usa gh(), state e radio() do app.js.

const ZH_JOBS = "thumbs/jobs.json";
const zh = { jobs: [], sha: null, timer: null, itemId: null, sending: false };

function zhB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function zhUnb64(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
async function zhBlobB64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function zhLoad() {
  try {
    const f = await gh(`/contents/${ZH_JOBS}?ref=${BRANCH}&t=${Date.now()}`);
    zh.jobs = JSON.parse(zhUnb64(f.content)).items || [];
    zh.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    zh.jobs = []; zh.sha = "";
  }
}

async function zhMutate(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await zhLoad();
    const data = { items: zh.jobs };
    fn(data);
    try {
      const body = { message, branch: BRANCH, content: zhB64(JSON.stringify(data, null, 2) + "\n") };
      if (zh.sha) body.sha = zh.sha;
      const res = await gh(`/contents/${ZH_JOBS}`, { method: "PUT", body: JSON.stringify(body) });
      zh.sha = res.content.sha;
      zh.jobs = data.items;
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

/** Pedido mais recente deste vídeo. */
function zhJob() {
  const id = state.editing?.id;
  if (!id) return null;
  return [...zh.jobs].reverse().find((j) => j.item_id === id) || null;
}

/** Caminho da imagem em chinês pronta (ou null). Usado pelo app.js na prévia, no download e ao salvar. */
function zhCoverPath() {
  const j = zhJob();
  if (j?.result?.image) return j.result.image;
  const cur = state.editing?.cover || "";
  return cur.startsWith("thumbs/out/") ? cur : null;
}
function zhCoverUrl() {
  const p = zhCoverPath();
  if (!p) return "";
  const v = zhJob()?.result?.at || "";
  return `${repoFileUrl(p)}?v=${encodeURIComponent(v)}`;
}

function zhRender() {
  const box = document.getElementById("ed-zh-status");
  if (!box || !state.editing) return;
  const j = zhJob();
  const busy = j && (j.status === "new" || j.status === "working");
  const go = document.getElementById("ed-zh-go");
  go.disabled = busy || zh.sending;
  go.lastChild.textContent = j?.result || j?.status === "error" ? "Traduzir de novo" : "Traduzir para chinês";
  const more = document.getElementById("ed-zh-more");
  more.classList.toggle("hidden", !j?.result);
  let html = "";
  if (zh.sending) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> Enviando o pedido…</p>`;
  else if (!j) html = "";
  else if (busy) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> ${uiEsc(j.step || "Na fila")}… (pode fechar esta tela; continua sozinho)</p>`;
  else if (j.status === "question") {
    html = `<p class="small"><b>${uiEsc(j.question?.text || "Qual texto devo traduzir?")}</b></p>
      <p class="row wrap">${(j.question?.options || []).map((o) => `<button type="button" class="ghost small" data-zh-answer="${uiEsc(o)}">${uiEsc(o)}</button>`).join("")}</p>
      <p class="muted small">Ou escreva o texto em Opções e clique em Traduzir de novo.</p>`;
  } else if (j.status === "error") {
    html = errorHtml(j.error, j.log_url);
  }
  if (j?.result && !busy) {
    const a = j.analysis || {};
    const tr = j.result.choice >= 0 ? (a.translations || [])[j.result.choice] : null;
    html += `<div class="ed-zh-res">
      <img class="ed-zh-img" src="${uiEsc(zhCoverUrl())}" alt="Thumb em chinês">
      <p class="ed-zh-zh" lang="zh-CN">${uiEsc(j.result.lines.join(" "))}</p>
      ${tr ? `<p class="muted small">${uiEsc(tr.pinyin)}</p>
        <p class="small">${(tr.parts || []).map((p) => `<b lang="zh-CN">${uiEsc(p.zh)}</b> = ${uiEsc(p.meaning)}`).join(" · ")}</p>` : ""}
      ${a.why ? `<p class="small">${uiEsc(a.why)}</p>` : ""}
      ${j.result.check && !(j.result.check.text_ok && !j.result.check.old_text_left) ? `<p class="small th-warn">${icon("alert")} ${uiEsc(j.result.check.note)}</p>` : ""}
      <p class="muted small">Ela vira a capa quando você salvar ou aprovar.</p>
    </div>`;
  }
  box.innerHTML = html;
  if (radio("ed-cover") === "zh") syncEditorVisibility();
}

function zhPoll() {
  clearTimeout(zh.timer);
  const j = zhJob();
  if (!j || !(j.status === "new" || j.status === "working")) return;
  zh.timer = setTimeout(async () => {
    if (!state.editing || state.editing.id !== zh.itemId) return;
    try { await zhLoad(); } catch (_) { /* tenta na próxima */ }
    zhRender();
    zhPoll();
  }, 8000);
}

async function zhStart(extra = {}) {
  const it = state.editing;
  if (!it) return;
  zh.sending = true; zhRender();
  try {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const job = {
      id, item_id: it.id, created_at: new Date().toISOString(), status: "new",
      target_text: document.getElementById("ed-zh-target").value.trim() || null,
      hint: document.getElementById("ed-zh-hint").value.trim() || null,
      editor: "auto", font: "noto", ...extra,
    };
    const vid = it.yt?.id || youtubeId(it.url);
    if (state.coverFile) {
      // imagem escolhida em "Enviar outra imagem" e ainda não salva: vai junto
      const ext = (state.coverFile.type.split("/")[1] || "jpg").replace("jpeg", "jpg");
      const path = `thumbs/in/${id}.${ext}`;
      await gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify({
        message: `thumbs: imagem do pedido ${id}`, branch: BRANCH, content: await zhBlobB64(state.coverFile) }) });
      job.source = { type: "upload", path };
    } else if (it.cover && !["youtube", "none"].includes(it.cover) && !it.cover.startsWith("thumbs/out/")) {
      job.source = { type: "upload", path: it.cover };
    } else if (vid) {
      job.source = { type: "youtube", video_id: vid, url: it.url };
    } else {
      throw new Error("Não achei a thumb deste vídeo.");
    }
    await zhMutate((d) => { d.items.push(job); }, `thumbs: traduzir a thumb de ${it.id}`);
    toast("Pedido enviado. A thumb em chinês fica pronta em 1 a 3 minutos.");
  } catch (e) {
    toast(e.message, true);
  } finally {
    zh.sending = false;
    zhRender();
    zhPoll();
  }
}

/** Chamado pelo app.js ao abrir a tela de revisão. */
async function zhOnOpen(it) {
  zh.itemId = it.id;
  clearTimeout(zh.timer);
  document.getElementById("ed-zh-target").value = "";
  document.getElementById("ed-zh-hint").value = "";
  zhRender();
  try { await zhLoad(); } catch (_) { return; }
  if (state.editing?.id !== it.id) return;
  zhRender();
  zhPoll();
}

(function zhInit() {
  const go = document.getElementById("ed-zh-go");
  if (!go) return;
  go.addEventListener("click", () => zhStart());
  document.getElementById("ed-zh-status").addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-zh-answer]");
    if (b) { document.getElementById("ed-zh-target").value = b.dataset.zhAnswer; zhStart({ target_text: b.dataset.zhAnswer }); }
  });
  document.querySelectorAll('input[name="ed-cover"]').forEach((r) => r.addEventListener("change", zhRender));
})();
