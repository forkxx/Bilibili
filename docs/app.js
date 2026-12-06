"use strict";

// ------------------------------------------------------------------ config
const QUEUE_PATH = "queue/queue.json";
const WORKFLOW = "processar-fila.yml";
const BRANCH = "main";

const CATEGORIES = [
  ["Jogos", [[17, "Jogos single-player (单机游戏)"], [171, "eSports (电子竞技)"], [65, "Jogos online (网络游戏)"],
    [172, "Jogos mobile (手机游戏)"], [173, "Jogos de tabuleiro (桌游棋牌)"], [136, "Jogos de ritmo (音游)"], [121, "GMV"]]],
  ["Conhecimento", [[201, "Ciência (科学科普)"], [124, "Sociedade/Direito/Psicologia (社科·法律·心理)"],
    [228, "História (人文历史)"], [207, "Finanças/Negócios (财经商业)"], [208, "Estudos (校园学习)"],
    [209, "Carreira (职业职场)"], [229, "Design/Criatividade (设计·创意)"], [122, "Tutoriais/DIY (野生技术协会)"]]],
  ["Tecnologia", [[95, "Celulares/Gadgets (数码)"], [230, "Software (软件应用)"], [231, "Computação (计算机技术)"],
    [232, "Engenharia (科工机械)"]]],
  ["Vida", [[21, "Dia a dia / vlog (日常)"], [138, "Humor (搞笑)"], [161, "Artesanato (手工)"], [162, "Desenho (绘画)"]]],
  ["Comida", [[76, "Receitas (美食制作)"], [212, "Explorando restaurantes (美食侦探)"], [213, "Reviews de comida (美食测评)"]]],
  ["Música", [[28, "Música original (原创音乐)"], [31, "Covers (翻唱)"], [59, "Instrumental (演奏)"],
    [193, "Clipes (MV)"], [130, "Música geral (音乐综合)"]]],
  ["Dança", [[20, "Otaku dance (宅舞)"], [154, "Dança geral (舞蹈综合)"]]],
  ["Filmes/Séries", [[182, "Comentário de filmes (影视杂谈)"], [183, "Edições de filmes (影视剪辑)"]]],
  ["Esportes", [[235, "Basquete (篮球)"], [249, "Futebol (足球)"], [164, "Academia (健身)"], [238, "Cultura esportiva (运动文化)"]]],
  ["Animais", [[218, "Gatos (喵星人)"], [219, "Cachorros (汪星人)"]]],
  ["Animação", [[24, "MAD·AMV"], [25, "MMD·3D"], [27, "Animação geral (综合)"]]],
];

const STATUS = {
  new: ["Buscando dados", "info"],
  draft: ["Rascunho", "draft"],
  ready: ["Aprovado", "ready"],
  uploading: ["Enviando", "busy"],
  done: ["Enviado", "done"],
  error: ["Erro", "error"],
};

const $ = (s) => document.querySelector(s);
const state = { repo: "", token: "", queue: { items: [] }, sha: null, editing: null, coverFile: null, progress: null, shorts: [] };

// ------------------------------------------------------------------ utils
function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = isError ? "error" : "";
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add("hidden"), isError ? 8000 : 3000);
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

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

function youtubeId(url) {
  try {
    const u = new URL(url.trim());
    if (u.hostname === "youtu.be") return u.pathname.slice(1).split("/")[0] || null;
    if (u.hostname.endsWith("youtube.com")) {
      if (u.searchParams.get("v")) return u.searchParams.get("v");
      const m = u.pathname.match(/^\/(shorts|live|embed)\/([^/?#]+)/);
      if (m) return m[2];
    }
  } catch (_) { /* inválido */ }
  return null;
}

function ytThumb(item) {
  const id = item.yt?.id || youtubeId(item.url);
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : "";
}

function ytThumbMax(item) {
  if (item.yt?.thumbnail) return item.yt.thumbnail;
  const id = youtubeId(item.url);
  return id ? `https://i.ytimg.com/vi/${id}/maxresdefault.jpg` : "";
}

function repoFileUrl(path) {
  return `https://raw.githubusercontent.com/${state.repo}/${BRANCH}/${path}`;
}

function toLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtDate(iso) {
  return iso ? new Date(iso).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }) : "";
}

function parseTags(text) {
  const out = [];
  for (let t of text.split(/[,，]/)) {
    t = t.trim().slice(0, 20);
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out.slice(0, 12);
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// ------------------------------------------------------------------ GitHub API
async function gh(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${state.repo}${path}`, {
    cache: "no-store",
    ...opts,
    headers: {
      Accept: "application/vnd.github+json",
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
  return res.status === 204 ? null : res.json();
}

async function loadQueue() {
  const data = await gh(`/contents/${QUEUE_PATH}?ref=${BRANCH}&t=${Date.now()}`);
  state.queue = JSON.parse(b64decodeUtf8(data.content));
  state.queue.items ||= [];
  state.sha = data.sha;
  return state.queue;
}

/** Lê a fila mais recente, aplica `fn` e grava. Repete em caso de conflito. */
async function mutateQueue(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await loadQueue();
    fn(state.queue);
    try {
      const res = await gh(`/contents/${QUEUE_PATH}`, {
        method: "PUT",
        body: JSON.stringify({
          message,
          branch: BRANCH,
          sha: state.sha,
          content: b64encodeUtf8(JSON.stringify(state.queue, null, 2) + "\n"),
        }),
      });
      state.sha = res.content.sha;
      render();
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar a fila. Tente de novo.");
}

async function uploadCover(itemId, file) {
  const ext = (file.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
  const path = `queue/covers/${itemId}-${Date.now().toString(36)}.${ext}`;
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  await gh(`/contents/${path}`, {
    method: "PUT",
    body: JSON.stringify({ message: `capa: ${itemId}`, branch: BRANCH, content: btoa(bin) }),
  });
  return path;
}

const SHORTS_PATH = "shorts/jobs.json";

async function loadShorts() {
  try {
    const f = await gh(`/contents/${SHORTS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    state.shorts = JSON.parse(b64decodeUtf8(f.content)).items || [];
  } catch (e) {
    state.shorts = [];
  }
}

function shortsJobFor(item) {
  const vid = item.yt?.id || youtubeId(item.url);
  return state.shorts.find((j) => (j.yt?.id || youtubeId(j.url)) === vid) || null;
}

/** Abre a análise de cortes do vídeo; cria a análise se ainda não existir. */
async function openCuts(item, btn) {
  let job = null;
  await loadShorts();
  job = shortsJobFor(item);
  if (!job) {
    btn.disabled = true;
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        let data = { items: [] };
        let sha;
        try {
          const f = await gh(`/contents/${SHORTS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
          data = JSON.parse(b64decodeUtf8(f.content));
          data.items ||= [];
          sha = f.sha;
        } catch (e) {
          if (e.status !== 404) throw e;
        }
        job = data.items.find((j) => (j.yt?.id || youtubeId(j.url)) === (item.yt?.id || youtubeId(item.url)));
        if (job) break;
        job = {
          id: newId(), url: item.url, status: "new", options: { count: 8, min: 20, max: 60 },
          created_at: new Date().toISOString(), clips: [], queue_id: item.id,
        };
        data.items.push(job);
        try {
          await gh(`/contents/${SHORTS_PATH}`, {
            method: "PUT",
            body: JSON.stringify({
              message: "shorts: analisar vídeo", branch: BRANCH, ...(sha ? { sha } : {}),
              content: b64encodeUtf8(JSON.stringify(data, null, 2) + "\n"),
            }),
          });
          break;
        } catch (e) {
          if (e.status !== 409 && e.status !== 422) throw e;
          job = null;
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      }
      if (!job) throw new Error("Conflito ao criar a análise de cortes. Tente de novo.");
    } catch (e) {
      btn.disabled = false;
      toast(e.message, true);
      return;
    }
  }
  location.href = `shorts.html#job-${encodeURIComponent(job.id)}`;
}

async function loadProgress() {
  try {
    const data = await gh(`/contents/progress.json?ref=status&t=${Date.now()}`);
    state.progress = JSON.parse(b64decodeUtf8(data.content));
  } catch (e) {
    state.progress = null;
  }
}

function fmtBytes(n) {
  if (!n && n !== 0) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
}

function fmtEta(sec) {
  if (!sec || !isFinite(sec)) return "";
  sec = Math.round(sec);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}min`;
}

function progressHtml(item) {
  const p = state.progress;
  if (!p || p.id !== item.id) return "";
  const pct = typeof p.percent === "number" ? Math.max(0, Math.min(100, p.percent)) : null;
  const bits = [];
  if (pct !== null) bits.push(`${pct.toFixed(pct >= 10 ? 0 : 1)}%`);
  if (p.done_bytes && p.total_bytes) bits.push(`${fmtBytes(p.done_bytes)} de ${fmtBytes(p.total_bytes)}`);
  if (p.speed) bits.push(`${fmtBytes(p.speed)}/s`);
  if (p.eta) bits.push(`faltam ${fmtEta(p.eta)}`);
  const age = (Date.now() - new Date(p.updated_at).getTime()) / 1000;
  if (age > 90) bits.push(`atualizado há ${fmtEta(age)}`);
  return `
    <div class="progress ${esc(p.phase || "")}">
      <div class="progress-label"><strong>${esc(p.label || "")}</strong> <span>${esc(bits.join(" · "))}</span></div>
      <div class="progress-track"><div class="progress-fill${pct === null ? " indeterminate" : ""}" style="width:${pct === null ? 100 : pct}%"></div></div>
    </div>`;
}

async function loadRuns() {
  try {
    const data = await gh(`/actions/workflows/${WORKFLOW}/runs?per_page=3`);
    const runs = data.workflow_runs || [];
    if (!runs.length) { $("#runs").textContent = "Nenhuma execução ainda."; return; }
    const label = (r) => r.status === "completed" ? (r.conclusion === "success" ? "✓ ok" : `✕ ${r.conclusion}`) :
      r.status === "in_progress" ? "⟳ rodando" : `… ${r.status}`;
    $("#runs").innerHTML = "Últimas execuções: " + runs.map((r) =>
      `<a href="${esc(r.html_url)}" target="_blank" rel="noopener">${label(r)} · ${fmtDate(r.created_at)}</a>`).join(" &nbsp;|&nbsp; ");
  } catch (e) {
    $("#runs").textContent = "";
  }
}

// ------------------------------------------------------------------ render
function cutsButton(item) {
  const job = shortsJobFor(item);
  if (!job) return `<button class="ghost small" data-act="cuts">✂ Checar cortes</button>`;
  const n = (job.clips || []).filter((c) => c.status !== "rejected").length;
  const label = ["new", "analyzing"].includes(job.status) ? "✂ Cortes (analisando)" : `✂ Ver cortes${n ? ` (${n})` : ""}`;
  return `<button class="ghost small" data-act="cuts">${label}</button>`;
}

function render() {
  const filter = $("#filter").value;
  const items = [...state.queue.items].reverse().filter((i) =>
    filter === "all" ? true : filter === "done" ? i.status === "done" : i.status !== "done");
  const box = $("#queue");
  if (!items.length) {
    box.innerHTML = `<p class="muted">Nada por aqui.</p>`;
    return;
  }
  box.innerHTML = items.map((i) => {
    const [label, cls] = STATUS[i.status] || [i.status, "draft"];
    const thumb = i.cover && !["youtube", "none"].includes(i.cover) ? repoFileUrl(i.cover) : ytThumb(i);
    const when = i.publish_at ? `🗓 ${fmtDate(i.publish_at)}` : "";
    const extra = [];
    const hasProgress = i.status === "uploading" && state.progress?.id === i.id;
    if (i.step && !hasProgress) extra.push(esc(i.step));
    if (i.status === "new" && i.auto_approve) extra.push("vai subir para a Bilibili assim que os dados chegarem");
    if (i.status === "done") {
      extra.push(i.bvid ? `<a href="https://www.bilibili.com/video/${esc(i.bvid)}" target="_blank" rel="noopener">${esc(i.bvid)}</a>`
        : `<a href="https://member.bilibili.com/platform/upload-manager/article" target="_blank" rel="noopener">ver no painel da Bilibili</a>`);
    }
    if (i.run_url && ["uploading", "error"].includes(i.status)) extra.push(`<a href="${esc(i.run_url)}" target="_blank" rel="noopener">log</a>`);
    return `
      <article class="item" data-id="${esc(i.id)}">
        <img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
        <div class="body">
          <div class="row space">
            <span class="badge ${cls}">${label}</span>
            <span class="muted small">${when}</span>
          </div>
          <h3>${esc(i.title || i.yt?.title || i.url)}</h3>
          <p class="muted small">${extra.join(" · ")}</p>
          ${i.status === "uploading" ? progressHtml(i) : ""}
          ${i.status === "error" ? `<pre class="error">${esc(i.error)}</pre>` : ""}
          <div class="row wrap">
            ${i.status === "draft" ? `<button class="primary small" data-act="approve">⬆ Upar para a Bilibili</button>` : ""}
            ${i.status === "new" && !i.auto_approve ? `<button class="primary small" data-act="autoup" title="Sobe com os dados do YouTube assim que forem buscados">⬆ Upar para a Bilibili</button>` : ""}
            ${i.status === "new" && i.auto_approve ? `<button class="ghost small" data-act="noautoup">Cancelar envio</button>` : ""}
            ${cutsButton(i)}
            ${i.status !== "uploading" ? `<button class="ghost small" data-act="edit">Editar</button>` : ""}
            ${i.status === "ready" ? `<button class="ghost small" data-act="unapprove">Voltar a rascunho</button>` : ""}
            ${i.status === "error" ? `<button class="primary small" data-act="retry">Tentar de novo</button>` : ""}
            ${i.status === "done" ? `<button class="ghost small" data-act="reupload">Enviar de novo</button>` : ""}
          </div>
        </div>
      </article>`;
  }).join("");
}

// ------------------------------------------------------------------ actions
async function refresh() {
  try {
    await Promise.all([loadQueue(), loadShorts()]);
    if (state.queue.items.some((i) => i.status === "uploading")) await loadProgress();
    render();
    loadRuns();
  } catch (e) {
    toast(e.message, true);
    if (e.status === 401 || e.status === 404) showSettings(true);
  }
}

async function addUrls() {
  const lines = $("#add-urls").value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const valid = lines.filter(youtubeId);
  const invalid = lines.filter((l) => !youtubeId(l));
  if (!valid.length) { toast("Nenhum link do YouTube válido.", true); return; }
  const auto = $("#add-auto").checked;
  $("#add-btn").disabled = true;
  try {
    await mutateQueue((q) => {
      for (const url of valid) {
        q.items.push({
          id: newId(), url, status: "new", auto_approve: auto, created_at: new Date().toISOString(),
          title: "", desc: "", tags: [], tid: 171, copyright: 1, cover: "youtube", publish_at: null,
        });
      }
    }, `fila: adicionar ${valid.length} vídeo(s)`);
    $("#add-urls").value = invalid.join("\n");
    toast(`${valid.length} vídeo(s) adicionados. O GitHub Actions vai buscar os dados em ~1 min.` +
      (invalid.length ? ` ${invalid.length} link(s) inválido(s) ficaram na caixa.` : ""));
  } catch (e) {
    toast(e.message, true);
  } finally {
    $("#add-btn").disabled = false;
  }
}

async function setStatus(id, status, extra = {}) {
  try {
    await mutateQueue((q) => {
      const it = q.items.find((x) => x.id === id);
      if (it) Object.assign(it, { status, error: null, step: null, updated_at: new Date().toISOString() }, extra);
    }, `fila: ${id} -> ${status}`);
  } catch (e) {
    toast(e.message, true);
  }
}

// ------------------------------------------------------------------ editor
function fillCategorySelect() {
  const sel = $("#ed-tid");
  sel.innerHTML = CATEGORIES.map(([group, opts]) =>
    `<optgroup label="${esc(group)}">${opts.map(([v, l]) => `<option value="${v}">${esc(l)} — ${v}</option>`).join("")}</optgroup>`
  ).join("") + `<option value="custom">Outro (digite o número ao lado)</option>`;
}

function updateCounters() {
  document.querySelectorAll(".counter[data-for]").forEach((c) => {
    c.textContent = `${$("#" + c.dataset.for).value.length}/${c.dataset.max}`;
  });
  $("#ed-tags-count").textContent = `${parseTags($("#ed-tags").value).length}/12`;
}

function radio(name, value) {
  if (value === undefined) return document.querySelector(`input[name="${name}"]:checked`)?.value;
  document.querySelectorAll(`input[name="${name}"]`).forEach((r) => { r.checked = r.value === String(value); });
}

function syncEditorVisibility() {
  $("#ed-source").classList.toggle("hidden", radio("ed-copyright") !== "2");
  $("#ed-cover-file").classList.toggle("hidden", radio("ed-cover") !== "custom");
  $("#ed-publish").classList.toggle("hidden", radio("ed-when") !== "schedule");
  const it = state.editing;
  if (!it) return;
  const preview = $("#ed-cover-preview");
  if (radio("ed-cover") === "custom") {
    if (state.coverFile) preview.src = URL.createObjectURL(state.coverFile);
    else if (it.cover && !["youtube", "none"].includes(it.cover)) preview.src = repoFileUrl(it.cover);
    else preview.removeAttribute("src");
  } else {
    preview.src = ytThumbMax(it);
  }
}

function openEditor(id) {
  const it = state.queue.items.find((x) => x.id === id);
  if (!it) return;
  state.editing = it;
  state.coverFile = null;
  $("#ed-heading").textContent = it.status === "new" ? "Editar (ainda buscando dados do YouTube)" : "Editar";
  $("#ed-url").textContent = it.url;
  $("#ed-url").href = it.url;
  $("#ed-title").value = it.title || "";
  $("#ed-desc").value = it.desc || "";
  $("#ed-desc-yt").classList.toggle("hidden", !it.yt?.description);
  $("#ed-tags").value = (it.tags || []).join(", ");
  const tid = Number(it.tid || 171);
  const known = CATEGORIES.some(([, opts]) => opts.some(([v]) => v === tid));
  $("#ed-tid").value = known ? String(tid) : "custom";
  $("#ed-tid-num").value = tid;
  $("#ed-tid2").value = it.tid_v2 || "";
  $("#ed-dynamic").value = it.dynamic || "";
  $("#ed-noreprint").checked = !!it.no_reprint;
  $("#ed-closereply").checked = !!it.close_reply;
  $("#ed-closedanmu").checked = !!it.close_danmu;
  radio("ed-copyright", it.copyright || 1);
  $("#ed-source").value = it.source || "";
  radio("ed-cover", it.cover && it.cover !== "youtube" ? "custom" : "youtube");
  $("#ed-cover-file").value = "";
  radio("ed-when", it.publish_at ? "schedule" : "now");
  $("#ed-publish").value = toLocalInput(it.publish_at);
  $("#ed-error").classList.add("hidden");
  $("#ed-approve").textContent = it.status === "ready" ? "Salvar (continua aprovado)" : "Salvar e aprovar envio";
  updateCounters();
  syncEditorVisibility();
  $("#editor").showModal();
}

function editorError(msg) {
  const el = $("#ed-error");
  el.textContent = msg;
  el.classList.remove("hidden");
}

async function saveEditor(approve) {
  const it = state.editing;
  const title = $("#ed-title").value.trim();
  const tags = parseTags($("#ed-tags").value);
  const tid = Number($("#ed-tid-num").value);
  let publishAt = null;
  if (radio("ed-when") === "schedule") {
    if (!$("#ed-publish").value) return editorError("Escolha a data e hora da publicação.");
    const d = new Date($("#ed-publish").value);
    if (d.getTime() < Date.now() + 5 * 60 * 1000) return editorError("A data de publicação precisa estar no futuro.");
    publishAt = d.toISOString();
  }
  if (approve) {
    if (!title) return editorError("Preencha o título.");
    if (!tid) return editorError("Escolha a categoria.");
  }
  const coverMode = radio("ed-cover");
  if (coverMode === "custom" && !state.coverFile && (!it.cover || it.cover === "youtube")) {
    return editorError("Escolha a imagem da thumb ou marque a original do YouTube.");
  }

  const buttons = document.querySelectorAll("#ed-form button");
  buttons.forEach((b) => { b.disabled = true; });
  try {
    let cover = coverMode === "youtube" ? "youtube" : it.cover;
    if (coverMode === "custom" && state.coverFile) {
      if (state.coverFile.size > 20 * 1024 * 1024) throw new Error("Imagem muito grande (máx. 20 MB).");
      toast("Enviando a thumb...");
      cover = await uploadCover(it.id, state.coverFile);
    }
    const fields = {
      title, desc: $("#ed-desc").value, tags, tid,
      tid_v2: Number($("#ed-tid2").value) || null,
      dynamic: $("#ed-dynamic").value.trim(),
      no_reprint: $("#ed-noreprint").checked,
      close_reply: $("#ed-closereply").checked,
      close_danmu: $("#ed-closedanmu").checked,
      copyright: Number(radio("ed-copyright") || 1),
      source: $("#ed-source").value.trim(),
      cover, publish_at: publishAt, updated_at: new Date().toISOString(),
    };
    await mutateQueue((q) => {
      const cur = q.items.find((x) => x.id === it.id);
      if (!cur) throw new Error("Esse item foi removido.");
      if (cur.status === "uploading") throw new Error("Esse vídeo já está sendo enviado; não dá mais para editar.");
      Object.assign(cur, fields);
      if (approve) {
        if (cur.status === "new") cur.auto_approve = true; // aprova assim que os dados chegarem
        else if (["draft", "error", "done"].includes(cur.status)) Object.assign(cur, { status: "ready", error: null, step: null });
      }
    }, `fila: editar ${it.id}`);
    $("#editor").close();
    toast(approve ? "Aprovado. O envio começa em instantes (ou no horário agendado)." : "Salvo.");
  } catch (e) {
    editorError(e.message);
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

async function deleteItem() {
  const it = state.editing;
  if (!it) return;
  if ($("#ed-delete").dataset.confirm !== "1") {
    $("#ed-delete").dataset.confirm = "1";
    $("#ed-delete").textContent = "Clique de novo para excluir";
    setTimeout(() => { $("#ed-delete").dataset.confirm = ""; $("#ed-delete").textContent = "Excluir"; }, 4000);
    return;
  }
  try {
    await mutateQueue((q) => { q.items = q.items.filter((x) => x.id !== it.id); }, `fila: excluir ${it.id}`);
    $("#editor").close();
    toast("Excluído da fila.");
  } catch (e) {
    editorError(e.message);
  }
}

// ------------------------------------------------------------------ settings
function guessRepo() {
  const host = location.hostname;
  if (host.endsWith(".github.io")) {
    const owner = host.split(".")[0];
    const repo = location.pathname.split("/").filter(Boolean)[0];
    if (repo) return `${owner}/${repo}`;
  }
  return "";
}

function showSettings(show) {
  $("#settings").classList.toggle("hidden", !show);
  $("#cfg-repo").value = state.repo || guessRepo();
  $("#cfg-token").value = state.token;
}

function showApp() {
  const ok = !!(state.repo && state.token);
  $("#add").classList.toggle("hidden", !ok);
  $("#queue-wrap").classList.toggle("hidden", !ok);
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  if (!ok) showSettings(true);
}

// ------------------------------------------------------------------ init
function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || guessRepo();
  state.token = localStorage.getItem("yt2bili.token") || "";
  fillCategorySelect();
  showApp();

  $("#btn-settings").onclick = () => showSettings($("#settings").classList.contains("hidden"));
  $("#cfg-save").onclick = () => {
    state.repo = $("#cfg-repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
    state.token = $("#cfg-token").value.trim();
    localStorage.setItem("yt2bili.repo", state.repo);
    localStorage.setItem("yt2bili.token", state.token);
    showSettings(false);
    showApp();
    refresh();
  };
  $("#cfg-logout").onclick = () => {
    localStorage.removeItem("yt2bili.token");
    state.token = "";
    showSettings(true);
    showApp();
  };
  $("#add-btn").onclick = addUrls;
  $("#btn-refresh").onclick = refresh;
  $("#filter").onchange = render;
  $("#btn-run").onclick = async () => {
    try {
      await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
      toast("Workflow disparado.");
      setTimeout(loadRuns, 4000);
    } catch (e) { toast(e.message, true); }
  };

  $("#queue").onclick = (ev) => {
    const btn = ev.target.closest("button[data-act]");
    if (!btn) return;
    const id = btn.closest(".item").dataset.id;
    const it = state.queue.items.find((x) => x.id === id);
    switch (btn.dataset.act) {
      case "edit": openEditor(id); break;
      case "approve":
        if (!it.title) { openEditor(id); toast("Preencha o título antes de upar."); break; }
        setStatus(id, "ready"); break;
      case "unapprove": setStatus(id, "draft"); break;
      case "autoup":
      case "noautoup": {
        const on = btn.dataset.act === "autoup";
        mutateQueue((q) => {
          const cur = q.items.find((x) => x.id === id);
          if (!cur) return;
          cur.auto_approve = on;
          // Se os dados já chegaram nesse meio-tempo, aprova direto
          if (on && cur.status === "draft") Object.assign(cur, { status: "ready", error: null, step: null });
        }, `fila: ${id} envio automático ${on ? "on" : "off"}`)
          .then(() => on && toast("Vai subir para a Bilibili assim que os dados do YouTube chegarem."))
          .catch((e) => toast(e.message, true));
        break;
      }
      case "cuts": openCuts(it, btn); break;
      case "retry": setStatus(id, it.failed_status || (it.yt ? "ready" : "new")); break;
      case "reupload": setStatus(id, "draft", { bvid: null, uploaded_at: null }); break;
    }
  };

  // editor
  ["#ed-title", "#ed-desc", "#ed-tags"].forEach((s) => $(s).addEventListener("input", updateCounters));
  // Descrição acompanha o título enquanto as duas forem iguais
  $("#ed-title").addEventListener("focus", () => { state.titleBefore = $("#ed-title").value; });
  $("#ed-title").addEventListener("input", () => {
    if ($("#ed-desc").value === state.titleBefore) $("#ed-desc").value = $("#ed-title").value;
    state.titleBefore = $("#ed-title").value;
    updateCounters();
  });
  $("#ed-tid").onchange = () => { if ($("#ed-tid").value !== "custom") $("#ed-tid-num").value = $("#ed-tid").value; };
  $("#ed-tid-num").oninput = () => {
    const v = $("#ed-tid-num").value;
    $("#ed-tid").value = [...$("#ed-tid").options].some((o) => o.value === v) ? v : "custom";
  };
  $("#ed-desc-yt").onclick = () => { $("#ed-desc").value = (state.editing?.yt?.description || "").slice(0, 2000); updateCounters(); };
  document.querySelectorAll('input[name="ed-copyright"], input[name="ed-cover"], input[name="ed-when"]')
    .forEach((r) => r.addEventListener("change", syncEditorVisibility));
  $("#ed-cover-file").onchange = () => { state.coverFile = $("#ed-cover-file").files[0] || null; syncEditorVisibility(); };
  $("#ed-save").onclick = () => saveEditor(false);
  $("#ed-approve").onclick = () => saveEditor(true);
  $("#ed-delete").onclick = deleteItem;

  if (state.repo && state.token) refresh();
  // Atualiza sozinho enquanto a aba estiver aberta
  setInterval(() => {
    if (document.visibilityState === "visible" && state.token && !$("#editor").open) refresh();
  }, 30000);
  // Enquanto algum vídeo estiver sendo enviado, atualiza a barra de progresso a cada 5 s
  setInterval(async () => {
    if (document.visibilityState !== "visible" || !state.token || $("#editor").open) return;
    if (!state.queue.items.some((i) => i.status === "uploading")) return;
    const before = state.progress?.id;
    await loadProgress();
    // O worker limpa o progresso quando termina: recarrega a fila para mostrar o novo status
    if (before && !state.progress?.id) await loadQueue().catch(() => {});
    render();
  }, 5000);
}

init();
