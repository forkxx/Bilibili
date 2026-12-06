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
  new: ["Buscando dados", "info", "clock"],
  draft: ["Rascunho", "draft", "pen"],
  ready: ["Aprovado", "ready", "check"],
  uploading: ["Enviando", "busy", "up"],
  done: ["Enviado", "done", "check"],
  error: ["Erro", "error", "alert"],
};

// Outras plataformas que recebem o mesmo vídeo depois da Bilibili (worker/platforms.py)
const PLATFORMS = { dailymotion: "Dailymotion", facebook: "Facebook" };
const TARGET_STATUS = {
  pending: ["aguardando", "info", "clock"],
  uploading: ["enviando", "busy", "up"],
  done: ["publicado", "done", "check"],
  error: ["erro", "error", "alert"],
};

// Etapas mostradas no card: índice de cada status
const STEPS = ["Dados", "Revisão", "Aprovado", "Enviando", "Publicado"];
const STEP_OF = { new: 0, draft: 1, ready: 2, uploading: 3, done: 4 };

const $ = (s) => document.querySelector(s);
const state = {
  repo: "", token: "", queue: { items: [] }, sha: null, editing: null, coverFile: null, progress: null, shorts: [],
  loaded: false, filter: localStorage.getItem("yt2bili.filter") || "active",
};

// ------------------------------------------------------------------ utils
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
    const label = (r) => r.status === "completed" ? (r.conclusion === "success" ? "ok" : r.conclusion === "cancelled" ? "cancelada" : "falhou") :
      r.status === "in_progress" ? "rodando agora" : "na fila do GitHub";
    $("#runs").innerHTML = "Últimas execuções: " + runs.map((r) =>
      `<a href="${esc(r.html_url)}" target="_blank" rel="noopener">${timeHtml(r.created_at, fmtAgo(r.created_at))} · ${esc(label(r))}</a>`).join(" · ");
  } catch (e) {
    $("#runs").textContent = "";
  }
}

// ------------------------------------------------------------------ render
function cutsButton(item) {
  const job = shortsJobFor(item);
  if (!job) return `<button class="ghost small" data-act="cuts">${icon("cut")}Checar cortes</button>`;
  const n = (job.clips || []).filter((c) => c.status !== "rejected").length;
  const label = ["new", "analyzing"].includes(job.status) ? "Cortes (analisando)" : `Ver cortes${n ? ` (${n})` : ""}`;
  return `<button class="ghost small" data-act="cuts">${icon("cut")}${label}</button>`;
}

function stepsHtml(item) {
  let cur = STEP_OF[item.status];
  let fail = -1;
  if (item.status === "error") {
    fail = item.failed_status === "new" ? 0 : item.failed_status === "ready" ? 3 : (item.yt ? 3 : 0);
    cur = fail;
  }
  if (cur === undefined) return "";
  return `<ol class="steps" aria-label="Etapas do envio">${STEPS.map((s, i) => {
    const cls = i === fail ? "fail" : i < cur || item.status === "done" ? "ok" : i === cur ? "now" : "";
    const sr = i === fail ? " (falhou aqui)" : cls === "ok" ? " (feito)" : cls === "now" ? " (agora)" : "";
    return `<li class="${cls}"${cls === "now" || cls === "fail" ? ' aria-current="step"' : ""}><i></i><span>${s}<span class="sr-only">${sr}</span></span></li>`;
  }).join("")}</ol>`;
}

const FILTERS = {
  active: (i) => i.status !== "done",
  done: (i) => i.status === "done",
  all: () => true,
};

function emptyHtml() {
  const art = `<svg viewBox="0 0 84 62" aria-hidden="true"><rect x="4" y="8" width="76" height="48" rx="11" fill="#fb7299" opacity=".18"/>
    <rect x="14" y="15" width="56" height="34" rx="7" fill="var(--card)" stroke="#fb7299" stroke-width="2"/>
    <path d="M36 25l12 7-12 7z" fill="#00aeec"/></svg>`;
  const total = state.queue.items.length;
  const msg = state.filter === "done"
    ? ["Nenhum vídeo enviado ainda", "Os vídeos aparecem aqui depois de publicados na Bilibili."]
    : total && state.filter === "active"
      ? ["Nada pendente", "Tudo o que estava na fila já foi enviado. Cole um link acima para mandar mais."]
      : ["A fila está vazia", "Cole um link do YouTube acima para começar."];
  return `<div class="card empty">${art}<b>${msg[0]}</b><p class="muted">${msg[1]}</p>
    ${state.filter !== "done" ? `<button class="primary small" data-act="focus-add">${icon("plus")}Colar um link</button>` : ""}</div>`;
}

function whenHtml(i) {
  if (i.status === "done" && i.uploaded_at) return `<span>${icon("check")} Enviado ${timeHtml(i.uploaded_at, fmtAgo(i.uploaded_at))}</span>`;
  if (i.publish_at) {
    const past = new Date(i.publish_at).getTime() < Date.now();
    return `<span>${icon("clock")} ${past ? "Agendado para" : "Publica"} ${timeHtml(i.publish_at, past ? fmtFull(i.publish_at) : fmtAhead(i.publish_at))}</span>`;
  }
  if (i.created_at && i.status !== "done") return `<span>Adicionado ${timeHtml(i.created_at, fmtAgo(i.created_at))}</span>`;
  return "";
}

/** Selos das outras plataformas (Dailymotion, Facebook) com link, motivo da espera e erro. */
function targetsHtml(i) {
  const t = i.targets || {};
  const keys = Object.keys(PLATFORMS).filter((p) => t[p]);
  if (!keys.length) return "";
  const future = i.publish_at && new Date(i.publish_at).getTime() > Date.now();
  const rows = keys.map((p) => {
    const x = t[p];
    let [label, cls, ic] = TARGET_STATUS[x.status] || [x.status, "info", "dot"];
    if (x.status === "pending") label = x.step || (i.status !== "done" ? "depois da Bilibili" : future ? "no horário agendado" : "na fila");
    const badge = badgeHtml(`${PLATFORMS[p]}: ${label}`, cls, ic);
    const link = x.status === "done" && x.url ? ` <a href="${esc(x.url)}" target="_blank" rel="noopener">Abrir</a>` : "";
    const retry = x.status === "error" ? ` <button class="ghost small" data-act="retry-target" data-p="${esc(p)}">${icon("refresh")}Tentar ${esc(PLATFORMS[p])} de novo</button>` : "";
    return `<span class="target">${badge}${link}${retry}</span>`;
  }).join("");
  const errs = keys.filter((p) => t[p].status === "error").map((p) => errorHtml(`${PLATFORMS[p]}: ${t[p].error || ""}`, t[p].run_url)).join("");
  return `<div class="targets" aria-label="Outras plataformas">${rows}</div>${errs}`;
}

function busyTarget(i) {
  return Object.values(i.targets || {}).some((t) => t && t.status === "uploading");
}

function render() {
  const all = state.queue.items;
  for (const k of Object.keys(FILTERS)) $(`#cnt-${k}`).textContent = all.filter(FILTERS[k]).length;
  document.querySelectorAll(".seg [data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.filter === state.filter)));
  const items = [...all].reverse().filter(FILTERS[state.filter] || FILTERS.active);
  const box = $("#queue");
  box.setAttribute("aria-busy", "false");
  if (!items.length) {
    box.innerHTML = emptyHtml();
    return;
  }
  box.innerHTML = items.map((i) => {
    const [label, cls, ic] = STATUS[i.status] || [i.status, "draft", "dot"];
    const thumb = i.cover && !["youtube", "none"].includes(i.cover) ? repoFileUrl(i.cover) : ytThumb(i);
    const title = i.title || i.yt?.title || i.url;
    const meta = [];
    if (i.yt?.channel) meta.push(esc(i.yt.channel));
    const when = whenHtml(i);
    if (when) meta.push(when);
    const hasProgress = (i.status === "uploading" || busyTarget(i)) && state.progress?.id === i.id;
    const notes = [];
    if (i.step && !hasProgress && i.status !== "error") notes.push(esc(i.step));
    if (i.status === "new" && i.auto_approve) notes.push("vai subir para a Bilibili assim que os dados chegarem");
    if (i.status === "done") {
      notes.push(i.bvid ? `<a href="https://www.bilibili.com/video/${esc(i.bvid)}" target="_blank" rel="noopener">Abrir ${esc(i.bvid)} na Bilibili</a>`
        : `<a href="https://member.bilibili.com/platform/upload-manager/article" target="_blank" rel="noopener">Ver no painel da Bilibili</a>`);
    }
    if (i.run_url && i.status === "uploading") notes.push(`<a href="${esc(i.run_url)}" target="_blank" rel="noopener">log</a>`);
    const dur = fmtDuration(i.yt?.duration);
    return `
      <article class="item" data-id="${esc(i.id)}" aria-labelledby="t-${esc(i.id)}">
        <div class="thumb">
          <img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
          ${dur ? `<span class="dur"><span class="sr-only">Duração </span>${dur}</span>` : ""}
        </div>
        <div class="body">
          <h3 id="t-${esc(i.id)}" class="clamp" title="${esc(title)}">${esc(title)}</h3>
          ${meta.length ? `<p class="meta">${meta.join('<span class="sep" aria-hidden="true"></span>')}</p>` : ""}
          ${stepsHtml(i)}
          ${notes.length ? `<p class="meta">${notes.join('<span class="sep" aria-hidden="true"></span>')}</p>` : ""}
          ${targetsHtml(i)}
          ${i.status === "uploading" || busyTarget(i) ? progressHtml(i) : ""}
          ${i.status === "error" ? errorHtml(i.error, i.run_url) : ""}
          <div class="item-foot">
            ${badgeHtml(label, cls, ic)}
            <div class="btns">
              ${cutsButton(i)}
              ${i.status !== "uploading" ? `<button class="ghost small" data-act="edit">${icon("pen")}Editar</button>` : ""}
              ${i.status === "ready" ? `<button class="ghost small" data-act="unapprove">Voltar a rascunho</button>` : ""}
              ${i.status === "new" && i.auto_approve ? `<button class="ghost small" data-act="noautoup">Cancelar envio</button>` : ""}
              ${i.status === "done" ? `<button class="ghost small" data-act="platforms">${icon("up")}Outras plataformas</button>` : ""}
              ${i.status === "done" ? `<button class="ghost small" data-act="reupload">Enviar de novo</button>` : ""}
              ${i.status === "draft" ? `<button class="primary small" data-act="approve">${icon("up")}Upar para a Bilibili</button>` : ""}
              ${i.status === "new" && !i.auto_approve ? `<button class="primary small" data-act="autoup" title="Sobe com os dados do YouTube assim que forem buscados">${icon("up")}Upar para a Bilibili</button>` : ""}
              ${i.status === "error" ? `<button class="primary small" data-act="retry">${icon("refresh")}Tentar de novo</button>` : ""}
            </div>
          </div>
        </div>
      </article>`;
  }).join("");
}

// ------------------------------------------------------------------ actions
async function refresh() {
  try {
    await Promise.all([loadQueue(), loadShorts()]);
    if (state.queue.items.some((i) => i.status === "uploading" || busyTarget(i))) await loadProgress();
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
  const wanted = Object.keys(PLATFORMS).filter((p) => $(`#add-pf-${p}`)?.checked);
  localStorage.setItem("vitrine.platforms", wanted.join(","));
  const targets = () => Object.fromEntries(wanted.map((p) => [p, { status: "pending" }]));
  $("#add-btn").disabled = true;
  try {
    await mutateQueue((q) => {
      for (const url of valid) {
        q.items.push({
          id: newId(), url, status: "new", auto_approve: auto, created_at: new Date().toISOString(),
          title: "", desc: "", tags: [], tid: 171, copyright: 1, cover: "youtube", publish_at: null,
          ...(wanted.length ? { targets: targets() } : {}),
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
  updatePreview();
}

/** Prévia do card como aparece na Bilibili: título, duração e quando publica. */
function updatePreview() {
  const it = state.editing;
  if (!it) return;
  const title = $("#ed-title").value.trim();
  const pt = $("#pv-title");
  pt.textContent = title || "Sem título ainda";
  pt.classList.toggle("placeholder", !title);
  const dur = fmtDuration(it.yt?.duration);
  $("#pv-dur").textContent = dur;
  $("#pv-dur").classList.toggle("hidden", !dur);
  let when = "publica assim que o envio terminar";
  if (radio("ed-when") === "schedule" && $("#ed-publish").value) {
    const iso = new Date($("#ed-publish").value).toISOString();
    when = `publica ${fmtAhead(iso)}`;
  }
  $("#pv-meta").textContent = `Seu canal · ${when}`;
}

const TABS = ["texto", "thumb", "pub", "adv"];
function selectTab(name, focus = false) {
  for (const t of TABS) {
    const on = t === name;
    const tab = $(`#tb-${t}`);
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    $(`#tab-${t}`).hidden = !on;
    if (on && focus) tab.focus();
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
  for (const p of Object.keys(PLATFORMS)) {
    const t = it.targets?.[p];
    const box = $(`#ed-pf-${p}`);
    box.checked = !!t;
    box.disabled = t?.status === "done" || t?.status === "uploading";
    $(`#ed-pf-${p}-st`).textContent = t?.status === "done" ? "(já publicado)" : t?.status === "uploading" ? "(enviando agora)" : "";
  }
  $("#ed-publish").value = toLocalInput(it.publish_at);
  $("#ed-error").classList.add("hidden");
  document.querySelectorAll(".tabs [role=tab]").forEach((t) => t.classList.remove("has-error"));
  selectTab("texto");
  $("#ed-approve").textContent = it.status === "ready" ? "Salvar (continua aprovado)"
    : it.status === "done" ? "Salvar" : "Salvar e aprovar envio";
  // Vídeo já na Bilibili: salvar não reenvia (para isso existe "Enviar de novo"); só manda às plataformas novas
  $("#ed-save").classList.toggle("hidden", it.status === "done");
  updateCounters();
  syncEditorVisibility();
  $("#editor").showModal();
}

/** Mostra o erro no editor; se o campo está em outra aba, abre essa aba e foca o campo. */
function editorError(msg, tab, field) {
  const el = $("#ed-error");
  el.textContent = msg;
  el.classList.remove("hidden");
  if (tab) {
    selectTab(tab);
    $(`#tb-${tab}`).classList.add("has-error");
    if (field) $(field)?.focus();
  }
}

async function saveEditor(approve) {
  const it = state.editing;
  const title = $("#ed-title").value.trim();
  const tags = parseTags($("#ed-tags").value);
  const tid = Number($("#ed-tid-num").value);
  let publishAt = null;
  if (radio("ed-when") === "schedule") {
    if (!$("#ed-publish").value) return editorError("Escolha a data e hora da publicação.", "pub", "#ed-publish");
    const d = new Date($("#ed-publish").value);
    if (d.getTime() < Date.now() + 5 * 60 * 1000) return editorError("A data de publicação precisa estar no futuro.", "pub", "#ed-publish");
    publishAt = d.toISOString();
  }
  if (approve) {
    if (!title) return editorError("Preencha o título.", "texto", "#ed-title");
    if (!tid) return editorError("Escolha a categoria.", "texto", "#ed-tid");
  }
  const coverMode = radio("ed-cover");
  if (coverMode === "custom" && !state.coverFile && (!it.cover || it.cover === "youtube")) {
    return editorError("Escolha a imagem da thumb ou marque a original do YouTube.", "thumb", "#ed-cover-file");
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
    const wantedPf = Object.keys(PLATFORMS).filter((p) => $(`#ed-pf-${p}`).checked);
    await mutateQueue((q) => {
      const cur = q.items.find((x) => x.id === it.id);
      if (!cur) throw new Error("Esse item foi removido.");
      if (cur.status === "uploading") throw new Error("Esse vídeo já está sendo enviado; não dá mais para editar.");
      Object.assign(cur, fields);
      // Outras plataformas: marca as novas como pendentes e tira as desmarcadas que ainda não foram
      const tg = { ...(cur.targets || {}) };
      for (const p of Object.keys(PLATFORMS)) {
        const keep = tg[p] && ["done", "uploading"].includes(tg[p].status);
        if (wantedPf.includes(p) && !tg[p]) tg[p] = { status: "pending" };
        else if (wantedPf.includes(p) && tg[p].status === "error") tg[p] = { status: "pending" };
        else if (!wantedPf.includes(p) && !keep) delete tg[p];
      }
      if (Object.keys(tg).length) cur.targets = tg; else delete cur.targets;
      if (approve) {
        if (cur.status === "new") cur.auto_approve = true; // aprova assim que os dados chegarem
        else if (["draft", "error"].includes(cur.status)) Object.assign(cur, { status: "ready", error: null, step: null });
      }
    }, `fila: editar ${it.id}`);
    $("#editor").close();
    const newPf = wantedPf.filter((p) => !it.targets?.[p] || it.targets[p].status === "error");
    toast(it.status === "done"
      ? (newPf.length ? `Salvo. O vídeo vai para ${newPf.map((p) => PLATFORMS[p]).join(" e ")} em instantes.` : "Salvo.")
      : approve ? "Aprovado. O envio começa em instantes (ou no horário agendado)." : "Salvo.");
  } catch (e) {
    editorError(e.message);
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

/** Exclui na hora e oferece "Desfazer" por alguns segundos. */
async function deleteItem() {
  const it = state.editing;
  if (!it) return;
  let removed = null, index = -1;
  try {
    await mutateQueue((q) => {
      index = q.items.findIndex((x) => x.id === it.id);
      if (index < 0) return;
      if (q.items[index].status === "uploading") throw new Error("Esse vídeo está sendo enviado agora; espere terminar para excluir.");
      [removed] = q.items.splice(index, 1);
    }, `fila: excluir ${it.id}`);
    $("#editor").close();
    if (!removed) return;
    toast("Vídeo excluído da fila.", {
      action: {
        label: "Desfazer",
        fn: () => mutateQueue((q) => {
          if (!q.items.some((x) => x.id === removed.id)) q.items.splice(Math.min(index, q.items.length), 0, removed);
        }, `fila: desfazer exclusão ${removed.id}`)
          .then(() => toast("Exclusão desfeita."))
          .catch((e) => toast(e.message, true)),
      },
    });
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
  $("#btn-settings").setAttribute("aria-expanded", String(show));
  $("#cfg-repo").value = state.repo || guessRepo();
  $("#cfg-token").value = state.token;
  $("#cfg-status").classList.add("hidden");
  updateTokenLink();
  if (show) $("#settings").scrollIntoView({ block: "nearest" });
}

/** Link que abre a criação do token no GitHub já com as permissões certas. */
function updateTokenLink() {
  const owner = $("#cfg-repo").value.trim().replace(/^https:\/\/github\.com\//, "").split("/")[0];
  const q = new URLSearchParams({
    name: "Site Vitrine", description: "Usado pelo site Vitrine (fila e cortes)",
    expires_in: "366", contents: "write", actions: "write",
  });
  if (owner) q.set("target_name", owner);
  $("#cfg-token-link").href = `https://github.com/settings/personal-access-tokens/new?${q}`;
}

function cfgStatus(ok, text) {
  const el = $("#cfg-status");
  el.className = `cfg-status ${ok ? "ok" : "bad"}`;
  el.innerHTML = `${icon(ok ? "check" : "alert")}<span></span>`;
  el.querySelector("span").textContent = text;
}

/** Testa repositório + token lendo a fila; só salva se funcionar. */
async function testAndSave() {
  const repo = $("#cfg-repo").value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\/$/, "");
  const token = $("#cfg-token").value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return cfgStatus(false, "Escreva o repositório no formato dono/nome, por exemplo forkxx/bilibili.");
  if (!token) return cfgStatus(false, "Cole o token do GitHub no passo 3.");
  const prev = { repo: state.repo, token: state.token };
  Object.assign(state, { repo, token });
  $("#cfg-save").disabled = true;
  try {
    await loadQueue();
    localStorage.setItem("yt2bili.repo", repo);
    localStorage.setItem("yt2bili.token", token);
    const n = state.queue.items.length;
    cfgStatus(true, `Conectado a ${repo} · fila com ${n} vídeo${n === 1 ? "" : "s"}.`);
    showApp();
    refresh();
    setTimeout(() => { if ($("#cfg-status").classList.contains("ok")) $("#settings").classList.add("hidden"); }, 2500);
  } catch (e) {
    Object.assign(state, prev);
    const msg = e.status === 401 ? "O GitHub recusou o token: ele está errado ou expirou."
      : e.status === 404 ? "Não achei a fila nesse repositório. Confira o nome e se o token tem acesso a ele."
        : e.status === 403 ? "O token não tem permissão. Ele precisa de Contents e Actions com leitura e escrita."
          : `Não consegui testar: ${e.message}`;
    cfgStatus(false, msg);
  } finally {
    $("#cfg-save").disabled = false;
  }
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
  $("#cfg-save").onclick = testAndSave;
  $("#cfg-repo").addEventListener("input", updateTokenLink);
  $("#cfg-close").onclick = () => showSettings(false);
  if (location.hash === "#configurar") showSettings(true);
  $("#cfg-logout").onclick = () => {
    localStorage.removeItem("yt2bili.token");
    state.token = "";
    showSettings(true);
    showApp();
    toast("Token apagado deste navegador.");
  };
  $("#add-btn").onclick = addUrls;
  const savedPf = (localStorage.getItem("vitrine.platforms") || "").split(",");
  for (const p of Object.keys(PLATFORMS)) { const b = $(`#add-pf-${p}`); if (b) b.checked = savedPf.includes(p); }
  $("#btn-refresh").onclick = refresh;
  document.querySelectorAll(".seg [data-filter]").forEach((b) => {
    b.onclick = () => {
      state.filter = b.dataset.filter;
      localStorage.setItem("yt2bili.filter", state.filter);
      render();
    };
  });
  $("#btn-run").onclick = async () => {
    try {
      await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
      toast("Processamento disparado. Começa em alguns segundos.");
      setTimeout(loadRuns, 4000);
    } catch (e) { toast(e.message, true); }
  };

  $("#queue").onclick = (ev) => {
    const btn = ev.target.closest("button[data-act]");
    if (!btn) return;
    if (btn.dataset.act === "focus-add") { $("#add-urls").focus(); return; }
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
      case "platforms": openEditor(id); selectTab("pub"); $("#ed-platforms").scrollIntoView({ block: "nearest" }); break;
      case "retry-target": {
        const p = btn.dataset.p;
        mutateQueue((q) => {
          const cur = q.items.find((x) => x.id === id);
          if (cur?.targets?.[p]) cur.targets[p] = { status: "pending" };
        }, `fila: ${id} ${p} de novo`)
          .then(() => toast(`${PLATFORMS[p]} volta para a fila de envio.`))
          .catch((e) => toast(e.message, true));
        break;
      }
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
  $("#ed-title").addEventListener("input", updatePreview);
  $("#ed-publish").addEventListener("input", updatePreview);
  // Abas do editor: clique e setas do teclado
  TABS.forEach((t, i) => {
    $(`#tb-${t}`).onclick = () => selectTab(t);
    $(`#tb-${t}`).onkeydown = (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        selectTab(TABS[(i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length], true);
      }
    };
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
    if (!state.queue.items.some((i) => i.status === "uploading" || busyTarget(i))) return;
    const before = state.progress?.id;
    await loadProgress();
    // O worker limpa o progresso quando termina: recarrega a fila para mostrar o novo status
    if (before && !state.progress?.id) await loadQueue().catch(() => {});
    render();
  }, 5000);
}

init();
