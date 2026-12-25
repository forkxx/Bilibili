"use strict";
// Página "Thumbs em chinês": pede ao GitHub Actions (worker/thumb_translate.py) para trocar o texto de uma
// thumb por chinês simplificado. O pedido fica em thumbs/jobs.json; a imagem enviada vai para thumbs/in/ e
// o resultado volta em thumbs/out/<id>.png, com a tradução, o significado e a explicação.

const JOBS_PATH = "thumbs/jobs.json";
const QUEUE_PATH = "queue/queue.json";
const WORKFLOW = "thumbs.yml";
const BRANCH = "main";
const MAX_UPLOAD_EDGE = 2560;

const STATUS = {
  new: ["Na fila", "info", "clock"],
  working: ["Traduzindo", "busy", "spinner"],
  question: ["Precisa de você", "draft", "alert"],
  done: ["Pronto", "done", "check"],
  error: ["Erro", "error", "alert"],
};
const EDITOR_LABEL = {
  gemini: "Editado com o Gemini (só a área do texto foi trocada)",
  "gemini-inteira": "Editado com o Gemini (imagem inteira)",
  local: "Editado com o editor próprio",
};

const $ = (s, el = document) => el.querySelector(s);
const state = { repo: "", token: "", data: { items: [] }, sha: null, pick: null, imgs: {}, timer: null };

// ------------------------------------------------------------------ utils
const esc = uiEsc;

function b64encodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
async function blobToB64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

function youtubeId(url) {
  try {
    const u = new URL(String(url).trim());
    if (u.hostname === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
    if (u.hostname.endsWith("youtube.com")) {
      if (u.searchParams.get("v")) return u.searchParams.get("v");
      const m = u.pathname.match(/^\/(shorts|live|embed)\/([^/?#]+)/);
      if (m) return m[2];
    }
  } catch (_) { /* inválido */ }
  return null;
}

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

// ------------------------------------------------------------------ GitHub API
async function gh(path, opts = {}) {
  const res = await ghFetch(`https://api.github.com/repos/${state.repo}${path}`, {
    cache: "no-store",
    ...opts,
    headers: {
      Accept: opts.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      Authorization: `Bearer ${state.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch (_) { /* sem corpo */ }
    const err = new Error(`GitHub ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  if (opts.raw) return res.blob();
  return res.status === 204 ? null : res.json();
}

async function loadJobs() {
  try {
    const f = await gh(`/contents/${JOBS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const changed = f.sha !== state.sha;
    state.data = JSON.parse(b64decodeUtf8(f.content));
    state.data.items ||= [];
    state.sha = f.sha;
    return changed;
  } catch (e) {
    if (e.status !== 404) throw e;
    const changed = state.sha !== "";
    state.data = { items: [] };
    state.sha = "";
    return changed;
  }
}

/** Lê a versão mais nova, aplica `fn` e grava. Repete em caso de conflito. */
async function mutate(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await loadJobs();
    fn(state.data);
    try {
      const body = { message, branch: BRANCH, content: b64encodeUtf8(JSON.stringify(state.data, null, 2) + "\n") };
      if (state.sha) body.sha = state.sha;
      const res = await gh(`/contents/${JOBS_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      state.sha = res.content.sha;
      render();
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

/** Imagem do repositório (funciona também com repositório privado): baixa com o token e vira blob: URL. */
async function repoImg(path, version) {
  const key = `${path}?${version || ""}`;
  if (!state.imgs[key]) {
    state.imgs[key] = gh(`/contents/${path}?ref=${BRANCH}&v=${encodeURIComponent(version || "")}`, { raw: true })
      .then((b) => URL.createObjectURL(b))
      .catch((e) => { delete state.imgs[key]; throw e; });
  }
  return state.imgs[key];
}

// ------------------------------------------------------------------ escolher a thumb
async function loadQueue() {
  try {
    const [f, sent] = await Promise.all([gh(`/contents/${QUEUE_PATH}?ref=${BRANCH}`), readSent(gh, BRANCH)]);
    const items = joinQueue({ items: JSON.parse(b64decodeUtf8(f.content)).items || [] }, sent.data).items;
    $("#th-queue").innerHTML = [...items].reverse()
      .map((i) => `<option value="${esc(i.url)}">${esc(i.yt?.title || i.title || i.url)}</option>`).join("");
  } catch (_) { /* sem fila */ }
}

function showPreview(src) {
  const box = $("#th-preview");
  box.classList.toggle("hidden", !src);
  if (src) box.querySelector("img").src = src;
}

function pickUrl() {
  const vid = youtubeId($("#th-url").value);
  if (!vid) { if (!state.pick || state.pick.type === "youtube") { state.pick = null; showPreview(""); } return; }
  state.pick = { type: "youtube", video_id: vid, url: $("#th-url").value.trim() };
  showPreview(`https://i.ytimg.com/vi/${vid}/hqdefault.jpg`);
}

async function pickFile(file) {
  if (!file) return;
  // Lê para a memória já: no Android o acesso ao arquivo pode acabar antes de enviar o pedido
  const data = await file.arrayBuffer().catch(() => null);
  if (!data) { toast("O aparelho não deixou abrir essa imagem. Escolha de novo.", true); return; }
  let blob = new Blob([data], { type: file.type }), ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg");
  const img = await createImageBitmap(blob).catch(() => null);
  if (!img) { toast("Não consegui abrir essa imagem.", true); return; }
  // PNG/JPEG até 2560 px vão como estão; o resto (WebP, HEIC, imagens enormes) vira PNG
  const big = Math.max(img.width, img.height) > MAX_UPLOAD_EDGE;
  if (big || !["png", "jpg"].includes(ext)) {
    const f = Math.min(1, MAX_UPLOAD_EDGE / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * f); c.height = Math.round(img.height * f);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    blob = await new Promise((r) => c.toBlob(r, "image/png"));
    ext = "png";
  }
  state.pick = { type: "upload", blob, ext, name: file.name };
  $("#th-url").value = "";
  showPreview(URL.createObjectURL(blob));
}

async function submit() {
  pickUrl();
  if (!state.pick) { toast("Cole um link do YouTube ou envie a imagem da thumb.", true); return; }
  const btn = $("#th-go");
  btn.disabled = true;
  try {
    const id = newId();
    const job = {
      id, created_at: new Date().toISOString(), status: "new",
      target_text: $("#th-target").value.trim() || null,
      hint: $("#th-hint").value.trim() || null,
      editor: $("#th-editor").value, font: $("#th-font").value,
    };
    if (state.pick.type === "upload") {
      const path = `thumbs/in/${id}.${state.pick.ext}`;
      toast("Enviando a imagem…");
      await gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify({
        message: `thumbs: imagem do pedido ${id}`, branch: BRANCH, content: await blobToB64(state.pick.blob) }) });
      job.source = { type: "upload", path, name: state.pick.name };
    } else {
      job.source = { type: "youtube", video_id: state.pick.video_id, url: state.pick.url };
    }
    await mutate((d) => { d.items.push(job); }, `thumbs: novo pedido ${id}`);
    toast("Pedido enviado. A tradução fica pronta em 1 a 3 minutos.");
    state.pick = null; showPreview(""); $("#th-url").value = ""; $("#th-file").value = "";
    $("#th-target").value = ""; $("#th-hint").value = "";
    poll();
  } catch (e) {
    failToast(e, submit);
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ lista
function sourceThumb(job) {
  if (job.source?.video_id && !job.source?.path) return `https://i.ytimg.com/vi/${job.source.video_id}/hqdefault.jpg`;
  return "";
}

function translationHtml(job) {
  const a = job.analysis, r = job.result;
  if (!a || !r) return "";
  const tr = a.translations || [];
  const cur = r.choice >= 0 ? tr[r.choice] : null;
  const parts = (cur?.parts || []).map((p) => `<li><b lang="zh-CN">${esc(p.zh)}</b> = ${esc(p.meaning)}</li>`).join("");
  const alts = tr.map((t, i) => i === r.choice ? "" : `
      <li class="th-alt">
        <div><b lang="zh-CN">${esc(t.lines.join(" / "))}</b> <span class="muted small">${esc(t.pinyin)}</span></div>
        <div class="small">${esc(t.difference)}</div>
        <button type="button" class="ghost small" data-act="choose" data-i="${i}">Gerar com esta</button>
      </li>`).join("");
  const chk = r.check;
  const chkHtml = chk ? `<p class="small ${chk.text_ok && !chk.old_text_left ? "muted" : "th-warn"}">${icon(chk.text_ok && !chk.old_text_left ? "check" : "alert")}
      Conferência: ${esc(chk.note)}</p>` : "";
  return `
    <div class="th-tr">
      <p class="muted small">Original: “${esc(a.source_phrase)}” · ${esc(a.emotion)}</p>
      <p class="th-zh" lang="zh-CN">${esc(r.lines.join(" "))}</p>
      ${cur ? `<p class="muted small">${esc(cur.pinyin)}</p>` : `<p class="muted small">Texto escrito por você</p>`}
      ${parts ? `<h4>Significado</h4><ul class="th-parts">${parts}</ul>` : ""}
      <h4>Interpretação</h4><p>${esc(a.interpretation)}</p>
      <h4>Por que funciona na Bilibili</h4><p>${esc(a.why)}</p>
      ${alts.trim() ? `<h4>Outras opções</h4><ul class="th-alts">${alts}</ul>` : ""}
      <details class="th-custom"><summary>Usar outro texto em chinês</summary>
        <p class="muted small">Uma linha por linha da thumb (${(a.blocks || []).filter((b) => b.translate).length}).</p>
        <textarea rows="2" lang="zh-CN" data-custom>${esc(r.lines.join("\n"))}</textarea>
        <div class="row end"><button type="button" class="ghost small" data-act="custom">Gerar com este texto</button></div>
      </details>
      ${chkHtml}
      ${(r.notes || []).length ? `<details><summary>Detalhes da edição</summary><ul class="small">${r.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></details>` : ""}
      <p class="muted small">${esc(EDITOR_LABEL[r.editor] || "")} · ${r.width}×${r.height} PNG</p>
    </div>`;
}

function jobHtml(job) {
  const [label, cls, ic] = STATUS[job.status] || STATUS.new;
  const busy = job.status === "new" || job.status === "working";
  const q = job.status === "question" && job.question;
  return `
  <article class="card th-job" data-job="${esc(job.id)}">
    <div class="row space wrap">
      <div class="row wrap">${badgeHtml(label, cls, ic)}
        ${job.step && busy ? `<span class="muted small">${esc(job.step)}…</span>` : ""}
        <span class="muted small">${timeHtml(job.created_at)}</span></div>
      <div class="row">
        ${job.result ? `<button type="button" class="primary small" data-act="download"><i data-icon="download"></i>Baixar PNG</button>` : ""}
        ${busy ? "" : `<button type="button" class="ghost small icon-only" data-act="remove" aria-label="Remover" title="Remover"><i data-icon="trash"></i></button>`}
      </div>
    </div>
    <div class="th-imgs">
      <figure><img data-src="${esc(job.source?.path || "")}" data-v="" src="${esc(sourceThumb(job))}" alt="Thumb original"><figcaption>Original</figcaption></figure>
      ${job.result ? `<figure><img data-src="${esc(job.result.image)}" data-v="${esc(job.result.at)}" alt="Thumb em chinês"><figcaption>Em chinês</figcaption></figure>`
        : busy ? `<figure class="th-wait"><div>${icon("spinner")}<span>Trocando o texto…</span></div></figure>` : ""}
    </div>
    ${q ? `<div class="th-q"><p><b>${esc(q.text)}</b></p><div class="row wrap">
        ${(q.options || []).map((o) => `<button type="button" class="ghost" data-act="answer" data-v="${esc(o)}">${esc(o)}</button>`).join("")}</div>
        <div class="row th-q-own"><input data-answer placeholder="Ou escreva o texto que devo traduzir"><button type="button" class="primary small" data-act="answer-own">Traduzir</button></div></div>` : ""}
    ${job.status === "error" ? `${errorHtml(job.error, job.log_url)}<div class="row end"><button type="button" class="ghost small" data-act="retry"><i data-icon="refresh"></i>Tentar de novo</button></div>` : ""}
    ${job.status === "done" || (busy && job.result) ? translationHtml(job) : ""}
  </article>`;
}

function render() {
  const items = [...(state.data.items || [])].reverse();
  $("#jobs").innerHTML = items.length ? items.map(jobHtml).join("")
    : `<p class="muted">Nenhuma tradução ainda. Cole o link de um vídeo ou envie a imagem da thumb acima.</p>`;
  hydrateIcons($("#jobs"));
  $("#jobs").querySelectorAll("img[data-src]").forEach(async (img) => {
    if (!img.dataset.src) return;
    try { img.src = await repoImg(img.dataset.src, img.dataset.v); } catch (_) { /* fica a miniatura do YouTube */ }
  });
}

async function onAction(btn) {
  const art = btn.closest("[data-job]");
  const id = art?.dataset.job;
  const job = state.data.items.find((j) => j.id === id);
  if (!job) return;
  const act = btn.dataset.act;
  const rerun = (fields, msg) => mutate((d) => {
    const j = d.items.find((x) => x.id === id);
    if (j) Object.assign(j, { status: "new", error: null, question: null, step: null }, fields);
  }, msg).then(() => { toast("Pedido enviado. Fica pronto em 1 a 3 minutos."); poll(); });
  try {
    if (act === "download") {
      const url = await repoImg(job.result.image, job.result.at);
      const a = document.createElement("a");
      a.href = url; a.download = `thumb-chines-${id}.png`;
      document.body.appendChild(a); a.click(); a.remove();
    } else if (act === "remove") {
      const before = JSON.parse(JSON.stringify(job));
      await mutate((d) => { d.items = d.items.filter((j) => j.id !== id); }, `thumbs: remover ${id}`);
      const undo = () => mutate((d) => { d.items.push(before); }, `thumbs: desfazer remoção ${id}`).then(render).catch((e) => failToast(e, undo));
      toast("Tradução removida.", { action: { label: "Desfazer", fn: undo } });
    } else if (act === "choose") {
      await rerun({ choice: Number(btn.dataset.i), custom_lines: null }, `thumbs: outra tradução ${id}`);
    } else if (act === "custom") {
      const lines = $("[data-custom]", art).value.split("\n").map((s) => s.trim()).filter(Boolean);
      if (!lines.length) { toast("Escreva o texto em chinês.", true); return; }
      await rerun({ custom_lines: lines }, `thumbs: texto próprio ${id}`);
    } else if (act === "answer" || act === "answer-own") {
      const v = act === "answer" ? btn.dataset.v : $("[data-answer]", art).value.trim();
      if (!v) { toast("Escreva qual texto devo traduzir.", true); return; }
      await rerun({ target_text: v, reanalyze: true }, `thumbs: resposta ${id}`);
    } else if (act === "retry") {
      await rerun({}, `thumbs: tentar de novo ${id}`);
    }
  } catch (e) {
    failToast(e, () => onAction(btn));
  }
}

// ------------------------------------------------------------------ atualização
async function refresh() {
  try {
    if (await loadJobs()) render();
  } catch (e) {
    failToast(e, refresh);
  }
}

/** Enquanto houver pedido andando, olha de novo a cada 8 s. */
function poll() {
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    await refresh();
    if ((state.data.items || []).some((j) => j.status === "new" || j.status === "working")) poll();
  }, 8000);
}

async function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || "";
  state.token = localStorage.getItem("yt2bili.token") || "";
  const ok = !!(state.repo && state.token);
  $("#need-token").classList.toggle("hidden", ok);
  $("#add").classList.toggle("hidden", !ok);
  $("#jobs-wrap").classList.toggle("hidden", !ok);
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  if (!ok) return;

  $("#th-url").addEventListener("input", pickUrl);
  $("#th-url").addEventListener("change", pickUrl);
  $("#th-file").addEventListener("change", (e) => pickFile(e.target.files[0]));
  $("#th-clear").onclick = () => { state.pick = null; showPreview(""); $("#th-url").value = ""; $("#th-file").value = ""; };
  $("#th-go").onclick = submit;
  $("#btn-refresh").onclick = refresh;
  $("#btn-run").onclick = async () => {
    try {
      await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
      toast("Processamento disparado. Começa em alguns segundos.");
      poll();
    } catch (e) { failToast(e, () => $("#btn-run").click()); }
  };
  $("#jobs").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-act]");
    if (btn) onAction(btn);
  });
  // colar uma imagem (Ctrl+V) também funciona
  document.addEventListener("paste", (ev) => {
    const f = [...(ev.clipboardData?.files || [])].find((x) => x.type.startsWith("image/"));
    if (f) pickFile(f);
  });
  // thumbs.html?url=<link do YouTube> já abre com o vídeo escolhido
  const pre = new URLSearchParams(location.search).get("url");
  if (pre) { $("#th-url").value = pre; pickUrl(); }

  loadQueue();
  await refresh();
  render();
  if ((state.data.items || []).some((j) => j.status === "new" || j.status === "working")) poll();
}

init();
