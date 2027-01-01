"use strict";
// Página "Editor de vídeos": você sobe os brutos, a Vitrine sugere os cortes e a ordem, mostra a prévia e gera o
// vídeo 1080p 16:9 e os Shorts/Reels 9:16. Tudo fica em editor/projects.json; o GitHub Actions (worker/editor.py)
// mede cada bruto (som, ação na tela, telas paradas), guarda o original e uma prévia leve na release "editor"
// e corta/monta os vídeos finais. A sugestão em si é calculada aqui no navegador, a partir das medições em
// editor/analysis/, então mudar a duração ou o número de Shorts é instantâneo.
//
// Envio dos arquivos: a API do GitHub não deixa o navegador mandar arquivos grandes para a release, então cada
// bruto vai em pedaços de 16 MB para a branch "editor-brutos". O worker junta os pedaços, guarda o arquivo
// inteiro na release e apaga a branch quando nenhum envio depende mais dela.

const DATA_PATH = "editor/projects.json";
const QUEUE_PATH = "queue/queue.json";
const WORKFLOW = "editor.yml";
const BRANCH = "main";
const UP_BRANCH = "editor-brutos";
const CHUNK = 16 * 1024 * 1024;
const TARGETS = [[0, "Tudo, sem as partes paradas"], [480, "~8 min"], [720, "~12 min"], [1200, "~20 min"]];
const SHORT_COUNTS = [0, 1, 2, 3, 5];
const SHORT_LENS = [30, 45, 60];
const DEFAULT_OPTS = { target: 720, hook: true, shorts: 3, slen: 45 };
const CLIP_COLORS = ["#7c3aed", "#00aeec", "#d6336c", "#2f9e44", "#d97706", "#0ea5a4", "#9333ea", "#e8590c"];

const $ = (s, el = document) => el.querySelector(s);
const esc = uiEsc;
const state = {
  repo: "", token: "", data: { items: [] }, sha: null, cur: null, plan: null, tab: "h", vSel: 0,
  local: new Map(), // id do bruto -> { file, url } (prévia na hora, antes de o GitHub processar)
  up: new Map(), // id do bruto -> { done, total, error }
  upChain: Promise.resolve(),
  an: new Map(), // caminho da medição -> dados
  saveTimer: null, dirty: false, saving: false, timer: null,
};

// ------------------------------------------------------------------ utils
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
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fmtBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`).replace(".", ",");

/** 75.5 -> "1:15.5" */
function fmtT(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const ss = (Math.round(s * 10) / 10).toFixed(1).replace(/\.0$/, "").padStart(2, "0").replace(/^(\d)\./, "0$1.");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
/** "1:15.5" / "75,5" / "1:02:03" -> segundos (NaN se inválido) */
function parseT(str) {
  const parts = String(str || "").trim().replace(",", ".").split(":");
  if (!parts[0] && parts.length === 1) return NaN;
  let t = 0;
  for (const p of parts) {
    if (!/^\d+(\.\d+)?$/.test(p)) return NaN;
    t = t * 60 + Number(p);
  }
  return t;
}
const fmtLen = (sec) => fmtDuration(sec) || "0:00";

// ------------------------------------------------------------------ GitHub API
async function gh(path, opts = {}) {
  const res = await ghFetch(path.startsWith("http") ? path : `https://api.github.com/repos/${state.repo}${path}`, {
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
  if (opts.raw) return res.text();
  return res.status === 204 ? null : res.json();
}

async function loadData() {
  try {
    const f = await gh(`/contents/${DATA_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const changed = f.sha !== state.sha;
    // arquivos acima de 1 MB vêm sem conteúdo: busca pelo blob
    const text = f.content ? b64decodeUtf8(f.content) : b64decodeUtf8((await gh(`/git/blobs/${f.sha}`)).content);
    state.data = JSON.parse(text);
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
  for (let attempt = 0; attempt < 6; attempt++) {
    await loadData();
    fn(state.data);
    try {
      const body = { message: `editor: ${message}`, branch: BRANCH, content: b64encodeUtf8(JSON.stringify(state.data, null, 2) + "\n") };
      if (state.sha) body.sha = state.sha;
      const res = await gh(`/contents/${DATA_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      state.sha = res.content.sha;
      cachePut("editor", state.data);
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await sleep(700 * (attempt + 1));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

const proj = (id = state.cur) => state.data.items.find((p) => p.id === id);
function updateProj(id, fn, message) {
  return mutate((d) => {
    const p = d.items.find((x) => x.id === id);
    if (!p) throw new Error("Esse projeto foi excluído.");
    fn(p);
    p.updated_at = new Date().toISOString();
  }, message);
}

// ------------------------------------------------------------------ envio dos brutos em pedaços
async function ensureUploadBranch() {
  try {
    await gh(`/git/ref/heads/${UP_BRANCH}`);
    return;
  } catch (e) { if (e.status !== 404) throw e; }
  // Branch nova sem histórico (não carrega o resto do repositório)
  const tree = await gh("/git/trees", { method: "POST", body: JSON.stringify({ tree: [{
    path: "LEIAME.md", mode: "100644", type: "blob",
    content: "Pedaços temporários dos brutos enviados pelo Editor de vídeos do site.\n" +
      "O GitHub Actions junta cada arquivo, guarda na release \"editor\" e apaga esta branch sozinho.\n" }] }) });
  const commit = await gh("/git/commits", { method: "POST", body: JSON.stringify({ message: "editor: branch dos brutos", tree: tree.sha, parents: [] }) });
  try {
    await gh("/git/refs", { method: "POST", body: JSON.stringify({ ref: `refs/heads/${UP_BRANCH}`, sha: commit.sha }) });
  } catch (e) { if (e.status !== 422) throw e; } // outra aba criou ao mesmo tempo
}

async function existingChunks(pid, cid) {
  try {
    const list = await gh(`/contents/brutos/${pid}/${cid}?ref=${UP_BRANCH}&t=${Date.now()}`);
    return new Map(list.map((e) => [e.name, e.size]));
  } catch (e) {
    if (e.status === 404) return new Map();
    throw e;
  }
}

/** Manda o arquivo em pedaços (um commit por pedaço na branch editor-brutos). Continua de onde parou. */
function uploadClip(pid, cid, file) {
  const st = { done: 0, total: Math.max(1, Math.ceil(file.size / CHUNK)), error: null, cancel: false };
  state.up.set(cid, st);
  renderClips();
  state.upChain = state.upChain.then(async () => {
    try {
      await ensureUploadBranch();
      const have = await existingChunks(pid, cid);
      for (let i = 0; i < st.total; i++) {
        if (st.cancel) return;
        const name = String(i).padStart(6, "0");
        const start = i * CHUNK, end = Math.min(file.size, start + CHUNK);
        if (have.get(name) === end - start) { st.done = i + 1; renderUp(cid); continue; }
        const content = await blobToB64(file.slice(start, end));
        for (let attempt = 0; ; attempt++) {
          try {
            const body = { message: `editor: bruto ${pid}/${cid} parte ${i + 1}/${st.total}`, branch: UP_BRANCH, content };
            if (have.has(name)) body.sha = (await gh(`/contents/brutos/${pid}/${cid}/${name}?ref=${UP_BRANCH}`)).sha;
            await gh(`/contents/brutos/${pid}/${cid}/${name}`, { method: "PUT", body: JSON.stringify(body) });
            break;
          } catch (e) {
            if (attempt >= 5 || e.status === 401 || e.status === 403 && !/rate|abuse|secondary/i.test(e.message)) throw e;
            if (e.status === 404 || /branch/i.test(e.message)) await ensureUploadBranch();
            await sleep(2000 * (attempt + 1) + (e.status === 403 ? 60000 : 0));
          }
        }
        st.done = i + 1;
        renderUp(cid);
      }
      await updateProj(pid, (p) => {
        const c = (p.clips || []).find((x) => x.id === cid);
        if (!c) return;
        Object.assign(c, { status: "uploaded", error: null, uploaded_at: new Date().toISOString() });
        if (p.status !== "analyzing") Object.assign(p, { status: "analyze", error: null, step: "Na fila para medir os brutos" });
      }, `bruto ${pid}/${cid} enviado`);
      state.up.delete(cid);
      toast(`"${file.name}" enviado. O GitHub vai medir e preparar a prévia (alguns minutos).`);
      render();
      poll();
    } catch (e) {
      st.error = e.message;
      renderClips();
      failToast(e, () => uploadClip(pid, cid, file), `Falhou ao enviar "${file.name}"`);
    }
  });
}

async function addFiles(files) {
  const p = proj();
  if (!p || !files.length) return;
  const vids = [...files].filter((f) => f.type.startsWith("video/") || /\.(mkv|flv|ts|mov|mp4|avi|webm|m4v)$/i.test(f.name));
  if (!vids.length) { toast("Escolha arquivos de vídeo.", true); return; }
  // o mesmo arquivo de um envio que parou: continua de onde parou
  const resume = [], fresh = [];
  for (const f of vids) {
    const old = (p.clips || []).find((c) => c.status === "uploading" && c.name === f.name && c.size === f.size && !state.up.has(c.id));
    (old ? resume : fresh).push([old, f]);
  }
  const added = fresh.map(([, f]) => ({
    id: newId(), name: f.name, size: f.size, type: f.type, source: "upload", status: "uploading",
    added_at: new Date().toISOString(), chunk: CHUNK,
  }));
  try {
    if (added.length) {
      await updateProj(p.id, (x) => { x.clips = [...(x.clips || []), ...added]; if (x.status === "error") x.status = "draft"; },
        `${added.length} bruto(s) em ${p.id}`);
    }
    added.forEach((c, i) => setLocal(c.id, fresh[i][1]));
    resume.forEach(([c, f]) => setLocal(c.id, f));
    render();
    added.forEach((c, i) => uploadClip(p.id, c.id, fresh[i][1]));
    resume.forEach(([c, f]) => uploadClip(p.id, c.id, f));
    if (resume.length) toast(`Continuando ${resume.length} envio(s) de onde parou.`);
  } catch (e) { failToast(e, () => addFiles(vids)); }
}

function setLocal(cid, file) {
  const old = state.local.get(cid);
  if (old) URL.revokeObjectURL(old.url);
  state.local.set(cid, { file, url: URL.createObjectURL(file) });
}

async function addLink() {
  const p = proj();
  const url = $("#raw-url").value.trim();
  if (!/^https?:\/\/\S+$/i.test(url)) { toast("Cole um link que comece com https://", true); return; }
  let name = url;
  try { const u = new URL(url); name = `${u.hostname.replace(/^www\./, "")}${u.pathname}`.slice(0, 60); } catch (_) { /* fica o link */ }
  try {
    await updateProj(p.id, (x) => {
      x.clips = [...(x.clips || []), { id: newId(), name, url, source: "link", status: "uploaded", added_at: new Date().toISOString() }];
      if (x.status !== "analyzing") Object.assign(x, { status: "analyze", error: null, step: "Na fila para buscar e medir os brutos" });
    }, `link em ${p.id}`);
    $("#raw-url").value = "";
    toast("Link adicionado. O GitHub vai baixar e medir o vídeo.");
    render();
    poll();
  } catch (e) { failToast(e, addLink); }
}

// ------------------------------------------------------------------ medições e sugestão
async function loadAnalyses(p) {
  const need = (p.clips || []).filter((c) => c.status === "ready" && c.analysis && !state.an.has(c.analysis));
  await Promise.all(need.map(async (c) => {
    try { state.an.set(c.analysis, JSON.parse(await gh(`/contents/${c.analysis}?ref=${BRANCH}`, { raw: true }))); }
    catch (e) { console.warn("medição", c.analysis, e); }
  }));
}

function quant(arr, q) {
  if (!arr.length) return 0;
  const s = Float64Array.from(arr).sort();
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
}

/** Sinais por janela de 0,5 s de um bruto: parado, quieto e "interesse" (som + subida de som + ação na tela). */
function signals(a) {
  const step = a.step || 0.5, n = a.loud.length;
  const frozen = new Uint8Array(n);
  for (const [s, e] of a.frozen || []) for (let i = Math.floor(s / step); i < Math.min(n, Math.ceil(e / step)); i++) frozen[i] = 1;
  const L = [], M = [];
  for (let i = 0; i < n; i++) if (!frozen[i]) { L.push(a.loud[i]); M.push(a.motion[i]); }
  const medL = quant(L, 0.5), hiL = Math.max(medL + 3, quant(L, 0.92));
  const mot = new Float32Array(n);
  for (let i = 0; i < n; i++) { let s = 0, k = 0; for (let j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) { s += a.motion[j]; k++; } mot[i] = s / k; }
  const Mm = [...mot].filter((_, i) => !frozen[i]);
  const medM = quant(Mm, 0.5), hiM = Math.max(medM + 5, quant(Mm, 0.92));
  const silent = Math.max(-62, medL - 20);
  const quiet = new Uint8Array(n), raw = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    quiet[i] = a.loud[i] < silent && mot[i] <= Math.max(4, medM * 0.6) ? 1 : 0;
    let prev = 0, k = 0;
    for (let j = Math.max(0, i - 6); j < i; j++) { prev += a.loud[j]; k++; }
    const rise = k ? Math.max(0, a.loud[i] - prev / k) : 0;
    raw[i] = frozen[i] ? -1 : 0.45 * clamp((a.loud[i] - medL) / (hiL - medL), -1, 2) + 0.25 * clamp(rise / 12, 0, 2) +
      0.30 * clamp((mot[i] - medM) / (hiM - medM), -1, 2);
  }
  const interest = new Float32Array(n), W = 10;
  let acc = 0;
  for (let i = 0; i < n + W; i++) {
    if (i < n) acc += raw[i];
    if (i - 2 * W >= 0) acc -= raw[i - 2 * W];
    const c = i - W;
    if (c >= 0 && c < n) interest[c] = acc / (Math.min(n, i + 1) - Math.max(0, i - 2 * W + 1));
  }
  return { step, n, frozen, quiet, interest, duration: a.duration || n * step };
}

function meanOf(sig, s, e) {
  const a = Math.floor(s / sig.step), b = Math.max(a + 1, Math.min(sig.n, Math.ceil(e / sig.step)));
  let t = 0;
  for (let i = a; i < b; i++) t += sig.interest[i];
  return t / (b - a);
}

/** Monta a sugestão: o que cortar e em que ordem no 16:9, e os melhores trechos para os Shorts. */
function suggest(p, opts) {
  const clips = (p.clips || []).filter((c) => c.status === "ready" && state.an.has(c.analysis));
  const segs = [], removed = [], blocks = [];
  const sigs = new Map();
  for (const c of clips) {
    const sig = signals(state.an.get(c.analysis));
    sigs.set(c.id, sig);
    const { n, step, frozen, quiet } = sig;
    // trechos mortos: imagem parada ou sem som e sem ação por 3 s ou mais
    const dead = [];
    let i = 0;
    while (i < n) {
      if (!(frozen[i] || quiet[i])) { i++; continue; }
      let j = i, fz = 0;
      while (j < n && (frozen[j] || quiet[j])) { fz += frozen[j]; j++; }
      if (j - i >= 6) dead.push([i * step, Math.min(sig.duration, j * step), fz > (j - i) / 2]);
      i = j;
    }
    let t = 0;
    const keep = [];
    for (const [s, e, fz] of dead) {
      const ks = t, ke = Math.min(sig.duration, s + 0.3);
      if (ke - ks >= 1.5) keep.push([ks, ke]);
      removed.push({ clip: c.id, start: +(s + 0.3).toFixed(2), end: +Math.max(s + 0.3, e - 0.3).toFixed(2),
        reason: fz ? "Tela parada (carregamento, menu ou pausa)" : "Sem som e sem ação" });
      t = Math.max(t, e - 0.3);
    }
    if (sig.duration - t >= 1.5) keep.push([t, sig.duration]);
    // blocos de ~15 s para escolher o que sai quando o vídeo precisa ficar mais curto
    for (const [s, e] of keep) {
      const nb = Math.max(1, Math.round((e - s) / 15)), len = (e - s) / nb;
      for (let k = 0; k < nb; k++) {
        const bs = s + k * len, be = k === nb - 1 ? e : s + (k + 1) * len;
        blocks.push({ clip: c.id, start: bs, end: be, score: meanOf(sig, bs, be), on: true });
      }
    }
  }
  let total = blocks.reduce((t, b) => t + b.end - b.start, 0);
  if (opts.target && total > opts.target * 1.05) {
    for (const b of [...blocks].sort((x, y) => x.score - y.score)) {
      if (total <= opts.target) break;
      b.on = false;
      total -= b.end - b.start;
    }
  }
  const scores = blocks.filter((b) => b.on).map((b) => b.score);
  const hi = quant(scores, 0.75), mid = quant(scores, 0.4);
  const label = (s) => (s >= hi ? "Ação forte" : s >= mid ? "Bom ritmo" : "Mais calmo, mas segura a história");
  // junta os blocos vizinhos que ficaram
  for (const b of blocks) {
    const last = segs[segs.length - 1];
    if (!b.on) {
      const lr = removed[removed.length - 1];
      if (lr && lr.clip === b.clip && Math.abs(lr.end - b.start) < 0.05 && lr.reason.startsWith("Mais calmo")) lr.end = +b.end.toFixed(2);
      else removed.push({ clip: b.clip, start: +b.start.toFixed(2), end: +b.end.toFixed(2), reason: `Mais calmo: cortado para caber em ${TARGETS.find((x) => x[0] === opts.target)?.[1] || "o tempo escolhido"}` });
      continue;
    }
    if (last && last.clip === b.clip && Math.abs(last.end - b.start) < 0.05) { last.end = b.end; last._s.push(b.score); continue; }
    segs.push({ clip: b.clip, start: b.start, end: b.end, _s: [b.score] });
  }
  const out = segs.map((s) => ({
    id: newId(), clip: s.clip, start: +s.start.toFixed(2), end: +s.end.toFixed(2), role: "conteudo",
    reason: label(s._s.reduce((a, b) => a + b, 0) / s._s.length), keep: true,
  }));
  // gancho: o momento mais forte (fora dos primeiros 20 s), mostrado antes de tudo
  if (opts.hook && out.length) {
    let best = null;
    for (const c of clips) {
      const sig = sigs.get(c.id);
      for (let i = 0; i < sig.n; i++) {
        const t = i * sig.step;
        if ((c === clips[0] && t < 20) || sig.frozen[i] || t < 5 || t > sig.duration - 4) continue;
        if (!best || sig.interest[i] > best.v) best = { clip: c.id, t, v: sig.interest[i] };
      }
    }
    if (best) out.unshift({ id: newId(), clip: best.clip, start: +(best.t - 5).toFixed(2), end: +(best.t + 3).toFixed(2),
      role: "gancho", reason: "Gancho: o lance mais forte antes de começar", keep: true });
  }
  // Shorts: as janelas com mais interesse, sem repetir trecho
  const v = [];
  if (opts.shorts > 0) {
    const L = opts.slen, cand = [];
    for (const c of clips) {
      const sig = sigs.get(c.id), W = Math.round(L / sig.step);
      if (sig.n < W) continue;
      const pre = new Float64Array(sig.n + 1), fz = new Uint32Array(sig.n + 1);
      for (let i = 0; i < sig.n; i++) { pre[i + 1] = pre[i] + sig.interest[i]; fz[i + 1] = fz[i] + sig.frozen[i]; }
      for (let i = 0; i + W <= sig.n; i += 2) {
        if (fz[i + W] - fz[i] > W * 0.15) continue;
        cand.push({ clip: c.id, start: i * sig.step, score: (pre[i + W] - pre[i]) / W });
      }
    }
    cand.sort((a, b) => b.score - a.score);
    for (const k of cand) {
      if (v.length >= opts.shorts) break;
      if (v.some((s) => s.clip === k.clip && Math.abs(s.start - k.start) < L)) continue;
      v.push({ id: newId(), clip: k.clip, start: +k.start.toFixed(2), end: +(k.start + L).toFixed(2),
        reason: k.score > 0.6 ? "Momento mais animado do material" : k.score > 0.25 ? "Trecho com bastante ação" : "Melhor trecho disponível",
        framing: "blur", zoom: 1.2, x: 0.5, title: "", keep: true });
    }
    v.sort((a, b) => clips.findIndex((c) => c.id === a.clip) - clips.findIndex((c) => c.id === b.clip) || a.start - b.start);
  }
  return { opts: { ...opts }, clips: clips.map((c) => c.id), h: { segments: out, removed }, v, made_at: new Date().toISOString() };
}

// ------------------------------------------------------------------ plano (edição) e gravação
const planClips = (p) => (p.clips || []).filter((c) => c.status === "ready").map((c) => c.id).join(",");
const hSegs = () => (state.plan?.h?.segments || []).filter((s) => s.keep !== false);
const segLen = (s) => Math.max(0, s.end - s.start);
const clipById = (id) => (proj()?.clips || []).find((c) => c.id === id);
const clipColor = (id) => CLIP_COLORS[Math.max(0, (proj()?.clips || []).findIndex((c) => c.id === id)) % CLIP_COLORS.length];

function changed() {
  state.dirty = true;
  state.plan.updated_at = new Date().toISOString();
  $("#save-state").textContent = "Alterações não salvas…";
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(savePlan, 3000);
}

async function savePlan() {
  clearTimeout(state.saveTimer);
  if (!state.dirty || !state.cur || state.saving) return;
  state.saving = true;
  $("#save-state").textContent = "Salvando…";
  const plan = JSON.parse(JSON.stringify(state.plan));
  try {
    await updateProj(state.cur, (p) => { p.plan = plan; }, `edição de ${state.cur}`);
    state.dirty = JSON.stringify(plan) !== JSON.stringify(state.plan);
    $("#save-state").textContent = state.dirty ? "Alterações não salvas…" : "Salvo";
    if (state.dirty) state.saveTimer = setTimeout(savePlan, 2000);
  } catch (e) {
    $("#save-state").textContent = "Não salvou";
    failToast(e, savePlan, "A edição não foi salva");
  } finally { state.saving = false; }
}

async function makeSuggestion(opts) {
  const p = proj();
  await loadAnalyses(p);
  state.plan = suggest(p, opts || state.plan?.opts || DEFAULT_OPTS);
  state.want = null;
  if (!state.plan.h.segments.length && !state.plan.v.length) toast("Não achei trechos aproveitáveis. Confira os brutos.", true);
  state.vSel = 0;
  player.stop();
  renderPlan();
  changed();
}

// ------------------------------------------------------------------ prévia
const srcOf = (clip) => state.local.get(clip?.id)?.url || clip?.proxy_url || "";

/** Toca uma lista de trechos em sequência num <video> (e, nos Shorts, um segundo <video> desfocado atrás). */
const player = {
  video: null, bg: null, list: [], i: 0, playing: false, raf: 0, onTick: null,
  setup(video, bg, onTick) {
    if (this.video !== video) this.stop();
    this.video = video; this.bg = bg; this.onTick = onTick;
  },
  async load(i, offset = 0, autoplay = true) {
    const seg = this.list[i];
    if (!seg) return this.stop();
    this.i = i;
    const src = srcOf(clipById(seg.clip));
    const v = this.video;
    if (!src) { this.stop(); this.onTick?.("noprev"); return; }
    for (const el of [v, this.bg].filter(Boolean)) {
      if (el.dataset.src !== src) {
        el.dataset.src = src;
        el.src = src;
        await new Promise((r) => { el.addEventListener("loadedmetadata", r, { once: true }); el.addEventListener("error", r, { once: true }); });
      }
      el.currentTime = seg.start + offset;
    }
    if (autoplay) {
      this.playing = true;
      try { await v.play(); } catch (_) { this.playing = false; }
      this.bg?.play().catch(() => {});
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => this.tick());
    }
    this.onTick?.();
  },
  tick() {
    if (!this.playing) return;
    const seg = this.list[this.i], v = this.video;
    if (seg && v.currentTime >= seg.end - 0.04) {
      if (this.i + 1 < this.list.length) { this.load(this.i + 1); return; }
      this.stop();
      this.onTick?.();
      return;
    }
    if (this.bg && Math.abs(this.bg.currentTime - v.currentTime) > 0.25) this.bg.currentTime = v.currentTime;
    this.onTick?.();
    this.raf = requestAnimationFrame(() => this.tick());
  },
  pause() { this.playing = false; this.video?.pause(); this.bg?.pause(); cancelAnimationFrame(this.raf); this.onTick?.(); },
  stop() { this.pause(); },
  elapsed() {
    const seg = this.list[this.i];
    if (!seg || !this.video) return 0;
    return this.list.slice(0, this.i).reduce((t, s) => t + segLen(s), 0) + clamp(this.video.currentTime - seg.start, 0, segLen(seg));
  },
};

function playH(i = 0) {
  player.setup($("#pv-h"), null, tickH);
  player.list = hSegs();
  player.load(i);
}

function tickH(flag) {
  const total = hSegs().reduce((t, s) => t + segLen(s), 0);
  const msg = $("#msg-h");
  msg.classList.toggle("hidden", flag !== "noprev");
  if (flag === "noprev") msg.textContent = "A prévia deste bruto ainda não está pronta.";
  const on = player.video === $("#pv-h");
  $("#h-pos").textContent = hSegs().length ? `${on ? `Trecho ${player.i + 1} de ${hSegs().length} · ${fmtLen(player.elapsed())}` : `${hSegs().length} trechos`} / ${fmtLen(total)}` : "";
  const playing = on && player.playing;
  $("#h-play").innerHTML = `${icon(playing ? "pause" : "play")}<span>${playing ? "Pausar" : on && player.elapsed() > 0 ? "Continuar" : "Ver prévia"}</span>`;
  document.querySelectorAll("#h-timeline [data-i]").forEach((el) => el.classList.toggle("cur", on && +el.dataset.i === player.i));
  document.querySelectorAll("#h-segs [data-i]").forEach((el) => el.classList.toggle("cur", on && +el.dataset.k === player.i));
  const bar = $("#h-timeline .ed-head-pos");
  if (bar) bar.style.left = `${total ? (100 * (on ? player.elapsed() : 0)) / total : 0}%`;
}

function vFrameStyle(s) {
  const fg = $("#pv-v"), bg = $("#pv-vbg");
  const x = clamp(Number(s.x ?? 0.5), 0, 1), z = clamp(Number(s.zoom || 1), 1, 3);
  if (s.framing === "crop") {
    bg.classList.add("hidden");
    fg.style.cssText = `width:100%;height:100%;object-fit:cover;object-position:${x * 100}% 50%;left:0;top:0;transform:none`;
  } else {
    bg.classList.remove("hidden");
    // vídeo inteiro (largura da tela × zoom) no meio, deslocado pela posição quando passa da largura
    const w = 100 * z;
    fg.style.cssText = `width:${w}%;height:auto;object-fit:contain;left:${-(w - 100) * x}%;top:50%;transform:translateY(-50%)`;
  }
}

function playV(k = state.vSel, offset = 0) {
  const s = (state.plan?.v || [])[k];
  if (!s) return;
  state.vSel = k;
  vFrameStyle(s);
  player.setup($("#pv-v"), s.framing === "crop" ? null : $("#pv-vbg"), tickV);
  player.list = [s];
  player.load(0, offset);
}

function tickV(flag) {
  const s = (state.plan?.v || [])[state.vSel];
  const msg = $("#msg-v");
  msg.classList.toggle("hidden", flag !== "noprev" && !!s);
  if (!s) msg.textContent = "Nenhum Short ainda. Clique em Novo Short.";
  else if (flag === "noprev") msg.textContent = "A prévia deste bruto ainda não está pronta.";
  const on = player.video === $("#pv-v");
  $("#v-pos").textContent = s ? `Short ${state.vSel + 1} · ${fmtLen(on ? player.elapsed() : 0)} / ${fmtLen(segLen(s))}` : "";
  const playing = on && player.playing;
  $("#v-play").innerHTML = `${icon(playing ? "pause" : "play")}<span>${playing ? "Pausar" : "Ver prévia"}</span>`;
}

/** Mostra o quadro do início do Short escolhido (sem tocar), para ajustar o enquadramento. */
function showVFrame() {
  const s = (state.plan?.v || [])[state.vSel];
  if (!s) { tickV(); return; }
  vFrameStyle(s);
  if (player.video === $("#pv-v") && player.playing) return;
  player.setup($("#pv-v"), s.framing === "crop" ? null : $("#pv-vbg"), tickV);
  player.list = [s];
  player.load(0, 0.5, false);
}

// ------------------------------------------------------------------ render da página
function statusBadge(p) {
  if (p.delete) return badgeHtml("Excluindo…", "busy", "spinner");
  const r = p.render || {};
  if (["requested", "rendering"].includes(r.status)) return badgeHtml("Gerando vídeos", "busy", "spinner");
  if (p.status === "analyze" || p.status === "analyzing") return badgeHtml("Preparando brutos", "busy", "spinner");
  if ((p.clips || []).some((c) => c.status === "uploading")) return badgeHtml("Enviando brutos", "busy", "up");
  if (p.status === "error") return badgeHtml("Erro", "error", "alert");
  if (r.status === "done") return badgeHtml("Vídeos prontos", "done", "check");
  if (r.status === "error") return badgeHtml("Falhou ao gerar", "error", "alert");
  if (p.status === "ready") return badgeHtml("Pronto para editar", "ready", "pen");
  return badgeHtml("Rascunho", "draft", "dot");
}

function render() {
  const ok = !!(state.repo && state.token);
  $("#need-token").classList.toggle("hidden", ok);
  if (!ok) return;
  const p = state.cur && proj();
  if (state.cur && !p) { state.cur = null; history.replaceState(history.state, "", "editor.html"); }
  $("#home").classList.toggle("hidden", !!p);
  $("#proj").classList.toggle("hidden", !p);
  if (!p) return renderHome();
  $("#proj-name").textContent = p.name || "Sem nome";
  $("#proj-badge").innerHTML = statusBadge(p);
  renderClips();
  renderSug();
  renderOut();
}

function renderHome() {
  const items = [...state.data.items].sort((a, b) => (b.updated_at || b.created_at || "").localeCompare(a.updated_at || a.created_at || ""));
  $("#proj-count").textContent = items.length ? `(${items.length})` : "";
  $("#projects").innerHTML = items.length ? items.map((p) => {
    const ready = (p.clips || []).filter((c) => c.status === "ready");
    const poster = ready.find((c) => c.poster_url)?.poster_url || (p.render?.outputs?.h?.thumb_url);
    const dur = ready.reduce((t, c) => t + (c.duration || 0), 0);
    const outs = (p.render?.outputs?.h ? 1 : 0) + (p.render?.outputs?.v || []).length;
    return `<article class="card ed-pcard" data-open="${esc(p.id)}" tabindex="0" role="button" aria-label="Abrir ${esc(p.name)}">
      <div class="ed-pthumb">${poster ? `<img src="${esc(poster)}" alt="" loading="lazy">` : icon("film")}</div>
      <div class="ed-pbody"><h3>${esc(p.name || "Sem nome")}</h3>
        <p class="muted small">${(p.clips || []).length} bruto(s)${dur ? ` · ${fmtLen(dur)} de material` : ""}${outs ? ` · ${outs} vídeo(s) pronto(s)` : ""} · ${timeHtml(p.updated_at || p.created_at, fmtAgo(p.updated_at || p.created_at))}</p>
        ${statusBadge(p)}</div></article>`;
  }).join("") : `<p class="muted">Nenhum projeto ainda. Crie o primeiro acima.</p>`;
}

function clipStatus(p, c) {
  const up = state.up.get(c.id);
  if (c.remove) return `<span class="muted small">Removendo…</span>`;
  if (up) {
    if (up.error) return `<span class="ed-err small">${icon("alert")} Envio parou: ${esc(up.error)}</span> <button class="ghost small" data-act="retry-up" data-c="${esc(c.id)}">Tentar de novo</button>`;
    const pct = Math.floor((100 * up.done) / up.total);
    return `<span class="ed-up"><span class="ed-bar"><span style="width:${pct}%"></span></span><span class="small" data-up="${esc(c.id)}">Enviando ${pct}% (${fmtBytes(Math.min(c.size, up.done * CHUNK))} de ${fmtBytes(c.size)})</span></span>`;
  }
  switch (c.status) {
    case "uploading": return `<span class="ed-err small">${icon("alert")} O envio parou no meio.</span> <label class="btn ghost small">Escolher o mesmo arquivo para continuar<input type="file" class="sr-only" data-resume="${esc(c.id)}" accept="video/*,.mkv,.flv,.ts"></label>`;
    case "uploaded": return badgeHtml(p.status === "analyzing" ? "Na fila do GitHub" : "Esperando o GitHub", "busy", "clock");
    case "processing": return badgeHtml(c.step || "Medindo", "busy", "spinner");
    case "ready": return badgeHtml(c.raw_expired ? "Pronto (original apagado)" : "Pronto", "done", "check");
    case "error": return `${badgeHtml("Erro", "error", "alert")} <span class="ed-err small">${esc(c.error || "")}</span> <button class="ghost small" data-act="retry-clip" data-c="${esc(c.id)}">Tentar de novo</button>`;
    default: return badgeHtml(c.status || "?", "info");
  }
}

function renderClips() {
  const p = proj();
  if (!p) return;
  const clips = p.clips || [];
  const ready = clips.filter((c) => c.status === "ready");
  // Tudo medido: os brutos se recolhem e a edição fica no alto (mudou de situação, abre ou fecha de novo)
  const pending = !clips.length || ready.length < clips.length || p.status !== "ready";
  if (state.rawOpen !== `${p.id}:${pending}`) { state.rawOpen = `${p.id}:${pending}`; $("#raw").open = pending; }
  $("#raw-sum").textContent = clips.length ? `${clips.length} bruto(s)${ready.length ? ` · ${fmtLen(ready.reduce((t, c) => t + (c.duration || 0), 0))} de material pronto` : ""}` : "";
  $("#clips").innerHTML = clips.map((c, i) => `<li class="ed-clip">
      <span class="ed-dot" style="background:${clipColor(c.id)}" aria-hidden="true"></span>
      <div class="ed-cthumb">${c.poster_url ? `<img src="${esc(c.poster_url)}" alt="" loading="lazy">` : icon(c.source === "link" ? "external" : "film")}</div>
      <div class="ed-cbody">
        <b class="ed-cname" title="${esc(c.url || c.name)}">${i + 1}. ${esc(c.name)}</b>
        <span class="muted small">${[c.size ? fmtBytes(c.size) : "", c.duration ? fmtLen(c.duration) : "", c.width ? `${c.width}×${c.height}` : "", c.fps ? `${Math.round(c.fps)} fps` : ""].filter(Boolean).join(" · ")}</span>
        <div>${clipStatus(p, c)}</div>
      </div>
      <div class="ed-cacts">
        <button class="ghost small icon-only" data-act="clip-up" data-c="${esc(c.id)}" aria-label="Subir na ordem" ${i === 0 ? "disabled" : ""}>${icon("up2")}</button>
        <button class="ghost small icon-only" data-act="clip-down" data-c="${esc(c.id)}" aria-label="Descer na ordem" ${i === clips.length - 1 ? "disabled" : ""}>${icon("down")}</button>
        <button class="ghost small icon-only danger" data-act="clip-del" data-c="${esc(c.id)}" aria-label="Remover ${esc(c.name)}">${icon("trash")}</button>
      </div></li>`).join("");
  const step = p.status === "analyze" || p.status === "analyzing" ? p.step : "";
  if (step) $("#clips").insertAdjacentHTML("beforeend", `<li class="ed-clip ed-step muted small">${icon("spinner")} ${esc(step)}${p.run_url ? ` · <a href="${esc(p.run_url)}" target="_blank" rel="noopener">ver execução</a>` : ""}</li>`);
  if (p.status === "error" && p.error) $("#clips").insertAdjacentHTML("beforeend", `<li class="ed-clip ed-err small">${icon("alert")} ${esc(p.error)}</li>`);
}

function renderUp(cid) {
  const el = document.querySelector(`[data-up="${CSS.escape(cid)}"]`);
  const st = state.up.get(cid), c = clipById(cid);
  if (!el || !st || !c) return renderClips();
  const pct = Math.floor((100 * st.done) / st.total);
  el.textContent = `Enviando ${pct}% (${fmtBytes(Math.min(c.size, st.done * CHUNK))} de ${fmtBytes(c.size)})`;
  el.previousElementSibling.firstElementChild.style.width = `${pct}%`;
}

function renderSug() {
  const p = proj();
  const ready = (p.clips || []).filter((c) => c.status === "ready");
  $("#sug").classList.toggle("hidden", !ready.length);
  if (!ready.length) return;
  if (!state.plan) {
    if (p.plan) state.plan = JSON.parse(JSON.stringify(p.plan));
    else { $("#sug-sum").textContent = "Montando a sugestão…"; makeSuggestion(DEFAULT_OPTS); return; }
  }
  renderPlan();
}

function renderOpts() {
  const o = state.plan.opts || DEFAULT_OPTS;
  $("#opt-target").innerHTML = TARGETS.map(([v, l]) => `<button type="button" data-target="${v}" aria-pressed="${o.target === v}">${esc(l)}</button>`).join("");
  $("#opt-shorts").innerHTML = SHORT_COUNTS.map((v) => `<button type="button" data-shorts="${v}" aria-pressed="${o.shorts === v}">${v === 0 ? "Nenhum" : v}</button>`).join("");
  $("#opt-slen").innerHTML = SHORT_LENS.map((v) => `<button type="button" data-slen="${v}" aria-pressed="${o.slen === v}">${v} s</button>`).join("");
  $("#opt-slen").classList.toggle("hidden", !o.shorts);
  $("#opt-hook").checked = !!o.hook;
}

function renderPlan() {
  const p = proj();
  if (!state.plan || !p) return;
  renderOpts();
  const segs = hSegs();
  const total = segs.reduce((t, s) => t + segLen(s), 0);
  const raw = (p.clips || []).filter((c) => c.status === "ready").reduce((t, c) => t + (c.duration || 0), 0);
  const stale = planClips(p) !== (state.plan.clips || []).join(",");
  $("#sug-sum").innerHTML = `<b>Vídeo 16:9:</b> ${fmtLen(total)} de ${fmtLen(raw)} de brutos, em ${segs.length} trecho(s)` +
    `${(state.plan.v || []).length ? ` · <b>${state.plan.v.length} Short(s)</b> de até ${Math.round(Math.max(...state.plan.v.map(segLen)))} s` : ""}.` +
    (stale ? `<span class="ed-warn">${icon("alert")} Os brutos ou a ordem mudaram depois desta sugestão. <button type="button" class="ghost small" data-act="redo">Sugerir de novo</button></span>` : "");
  $("#v-count").textContent = (state.plan.v || []).length;
  // linha do tempo do vídeo final
  $("#h-timeline").innerHTML = segs.map((s, i) => `<button type="button" class="ed-tl${s.role === "gancho" ? " hook" : ""}" data-i="${i}" style="flex-grow:${segLen(s)};background:${clipColor(s.clip)}" title="Trecho ${i + 1}: ${esc(clipById(s.clip)?.name || "")} ${fmtT(s.start)}–${fmtT(s.end)}"><span class="sr-only">Tocar trecho ${i + 1}</span></button>`).join("") +
    `<span class="ed-head-pos" aria-hidden="true"></span>`;
  // mapa: o que foi usado de cada bruto
  $("#h-map").innerHTML = (p.clips || []).filter((c) => c.status === "ready").map((c) => {
    const d = c.duration || 1;
    const used = (state.plan.h.segments || []).map((s, k) => ({ ...s, k })).filter((s) => s.clip === c.id);
    const rem = (state.plan.h.removed || []).filter((r) => r.clip === c.id);
    const piece = (s, cls, title, bg = "") => `<span class="${cls}" style="left:${(100 * s.start) / d}%;width:${Math.max(0.3, (100 * segLen(s)) / d)}%${bg ? `;background:${bg}` : ""}" title="${esc(title)}"></span>`;
    return `<div class="ed-mrow"><span class="ed-mname small" title="${esc(c.name)}"><span class="ed-dot" style="background:${clipColor(c.id)}"></span>${esc(c.name)}</span>
      <div class="ed-mbar">${rem.map((r) => piece(r, "rm", `Cortado ${fmtT(r.start)}–${fmtT(r.end)}: ${r.reason}`)).join("")}
      ${used.map((s) => piece(s, `use${s.keep === false ? " off" : ""}${s.role === "gancho" ? " hook" : ""}`, `${s.role === "gancho" ? "Gancho" : `Trecho ${s.k + 1}`} ${fmtT(s.start)}–${fmtT(s.end)}: ${s.reason || ""}`, s.role === "gancho" ? "" : clipColor(c.id))).join("")}
      ${(state.plan.v || []).filter((s) => s.clip === c.id).map((s) => piece(s, "short", `Short ${state.plan.v.indexOf(s) + 1}: ${fmtT(s.start)}–${fmtT(s.end)}`)).join("")}</div></div>`;
  }).join("") + `<p class="muted small ed-legend"><span class="lg use"></span>no vídeo 16:9 <span class="lg hook"></span>gancho <span class="lg short"></span>Short <span class="lg rm"></span>cortado (passe o mouse para ver o motivo)</p>`;
  // lista de trechos
  let k = -1;
  $("#h-segs").innerHTML = (state.plan.h.segments || []).map((s, i) => {
    const c = clipById(s.clip);
    if (s.keep !== false) k++;
    return `<li class="ed-seg${s.keep === false ? " off" : ""}${s.role === "gancho" ? " hook" : ""}" data-i="${i}" data-k="${s.keep === false ? -1 : k}">
      <span class="ed-num" style="background:${clipColor(s.clip)}">${i + 1}</span>
      <div class="ed-sbody">
        <div class="ed-sline"><b class="ed-cname">${esc(c?.name || "bruto removido")}</b>${s.reason ? `<span class="ed-chip">${esc(s.reason)}</span>` : ""}</div>
        <div class="ed-times">
          <label><span class="sr-only">Começa em</span><input data-f="start" value="${esc(fmtT(s.start))}" inputmode="decimal" size="7"></label>
          <span aria-hidden="true">→</span>
          <label><span class="sr-only">Termina em</span><input data-f="end" value="${esc(fmtT(s.end))}" inputmode="decimal" size="7"></label>
          <span class="muted small">${fmtLen(segLen(s))}</span>
        </div>
      </div>
      <div class="ed-sacts">
        <button class="ghost small icon-only" data-act="seg-play" aria-label="Tocar a partir deste trecho" ${s.keep === false ? "disabled" : ""}>${icon("play")}</button>
        <button class="ghost small icon-only" data-act="seg-up" aria-label="Mover para cima" ${i === 0 ? "disabled" : ""}>${icon("up2")}</button>
        <button class="ghost small icon-only" data-act="seg-down" aria-label="Mover para baixo" ${i === state.plan.h.segments.length - 1 ? "disabled" : ""}>${icon("down")}</button>
        <label class="ed-keep" title="Usar no vídeo"><input type="checkbox" data-act="seg-keep" ${s.keep === false ? "" : "checked"}><span class="sr-only">Usar no vídeo</span></label>
        <button class="ghost small icon-only danger" data-act="seg-del" aria-label="Apagar trecho">${icon("x")}</button>
      </div></li>`;
  }).join("") || `<li class="muted small">Nenhum trecho. Use Adicionar trecho.</li>`;
  const first = clipById(segs[0]?.clip);
  if (first?.poster_url && !$("#pv-h").src) $("#pv-h").poster = first.poster_url;
  renderShorts();
  renderTab();
  tickH();
  renderWant();
}

function renderShorts() {
  const list = state.plan.v || [];
  if (state.vSel >= list.length) state.vSel = Math.max(0, list.length - 1);
  $("#v-list").innerHTML = list.map((s, i) => {
    const c = clipById(s.clip);
    return `<li class="ed-short${i === state.vSel ? " sel" : ""}" data-v="${i}">
      <div class="row space"><button type="button" class="ed-vpick" data-act="v-sel"><b>Short ${i + 1}</b> <span class="muted small">${fmtLen(segLen(s))} · ${esc(c?.name || "")}</span></button>
        <button class="ghost small icon-only danger" data-act="v-del" aria-label="Apagar Short ${i + 1}">${icon("x")}</button></div>
      ${s.reason ? `<span class="ed-chip">${esc(s.reason)}</span>` : ""}
      <label class="small">Título (para a fila)<input data-vf="title" value="${esc(s.title || "")}" maxlength="80" placeholder="${esc(`${proj()?.name || "Short"} #${i + 1}`)}"></label>
      <div class="ed-times">
        <label><span class="sr-only">Começa em</span><input data-vf="start" value="${esc(fmtT(s.start))}" inputmode="decimal" size="7"></label>
        <span aria-hidden="true">→</span>
        <label><span class="sr-only">Termina em</span><input data-vf="end" value="${esc(fmtT(s.end))}" inputmode="decimal" size="7"></label>
      </div>
      <div class="seg ed-frame" role="group" aria-label="Enquadramento">
        <button type="button" data-framing="blur" aria-pressed="${s.framing !== "crop"}" title="A tela inteira no meio, com o próprio vídeo desfocado atrás (bom para RTS: aparece o mapa todo)">Tela inteira + fundo</button>
        <button type="button" data-framing="crop" aria-pressed="${s.framing === "crop"}" title="Recorta uma faixa vertical da tela, ocupando tudo">Recorte vertical</button>
      </div>
      <label class="small ed-range">Posição <input type="range" min="0" max="1" step="0.01" data-vf="x" value="${s.x ?? 0.5}"></label>
      ${s.framing === "crop" ? "" : `<label class="small ed-range">Zoom <input type="range" min="1" max="2.5" step="0.05" data-vf="zoom" value="${s.zoom || 1}"></label>`}
    </li>`;
  }).join("") || `<li class="muted small">Nenhum Short. Escolha a quantidade acima ou clique em Novo Short.</li>`;
  if (state.tab === "v") showVFrame();
}

function renderTab() {
  const h = state.tab === "h";
  $("#tab-h").setAttribute("aria-pressed", String(h)); $("#tab-h").setAttribute("aria-selected", String(h));
  $("#tab-v").setAttribute("aria-pressed", String(!h)); $("#tab-v").setAttribute("aria-selected", String(!h));
  $("#pane-h").classList.toggle("hidden", !h);
  $("#pane-v").classList.toggle("hidden", h);
  $("#player-h").classList.toggle("hidden", !h);
  $("#player-v").classList.toggle("hidden", h);
}

function renderWant() {
  const p = proj(), r = p.render || {};
  const busy = ["requested", "rendering"].includes(r.status);
  const segs = hSegs(), total = segs.reduce((t, s) => t + segLen(s), 0);
  const want = state.want || (state.want = { h: true, v: new Set((state.plan?.v || []).map((s) => s.id)) });
  $("#out-want").innerHTML = `<label class="inline"><input type="checkbox" data-want="h" ${want.h && segs.length ? "checked" : ""} ${segs.length ? "" : "disabled"}>Vídeo 16:9 1080p (${fmtLen(total)})</label>` +
    (state.plan?.v || []).map((s, i) => `<label class="inline"><input type="checkbox" data-want="${esc(s.id)}" ${want.v.has(s.id) ? "checked" : ""}>Short ${i + 1} 9:16 (${fmtLen(segLen(s))})</label>`).join("");
  $("#out-go").disabled = busy;
}

function renderOut() {
  const p = proj(), r = p.render || {};
  const busy = ["requested", "rendering"].includes(r.status);
  $("#out-step").innerHTML = busy ? `${icon("spinner")} ${esc(r.step || "Na fila do GitHub…")}${r.run_url ? ` · <a href="${esc(r.run_url)}" target="_blank" rel="noopener">ver execução</a>` : ""}`
    : r.status === "error" ? `<span class="ed-err">${icon("alert")} ${esc(r.error || "Falhou")}</span>${r.run_url ? ` · <a href="${esc(r.run_url)}" target="_blank" rel="noopener">ver log</a>` : ""}` : "";
  $("#out-go").disabled = busy;
  if (state.plan) renderWant();
  const o = r.outputs || {};
  $("#out").classList.toggle("hidden", !o.h && !(o.v || []).length);
  const stale = r.done_at && state.plan?.updated_at && state.plan.updated_at > r.done_at;
  const q = p.queued || {};
  const card = (key, out, label, vertical) => `<article class="ed-file${vertical ? " v" : ""}">
      <a class="ed-fthumb" href="${esc(out.url)}" target="_blank" rel="noopener">${out.thumb_url ? `<img src="${esc(out.thumb_url)}" alt="" loading="lazy">` : icon("film")}<span class="dur">${fmtLen(out.duration)}</span></a>
      <div class="ed-fbody"><b>${esc(label)}</b><span class="muted small">${vertical ? "1080×1920" : "1920×1080"} · ${fmtBytes(out.size || 0)} · ${timeHtml(out.at, fmtAgo(out.at))}</span>
        <div class="row wrap">
          <a class="btn ghost small" href="${esc(out.url)}" download>${icon("download")}Baixar MP4</a>
          <button class="ghost small icon-only danger" type="button" data-act="out-del" data-key="${esc(key)}" aria-label="Apagar este vídeo do GitHub" title="Apagar este vídeo do GitHub">${icon("trash")}</button>
          ${q[key] ? `<a data-bili class="btn ghost small" href="./">${icon("check")}Na fila da Bilibili</a>`
            : `<button data-bili class="primary bili small" type="button" data-act="queue" data-key="${esc(key)}">${icon("up")}${vertical ? "Mandar para a fila" : "Mandar para a fila da Bilibili"}</button>`}
        </div></div></article>`;
  const vs = (o.v || []).map((out) => {
    const i = (state.plan?.v || []).findIndex((s) => s.id === out.id);
    return card(`v:${out.id}`, out, `Short ${i >= 0 ? i + 1 : ""}${out.title ? ` · ${out.title}` : ""}`.trim(), true);
  });
  $("#out-files").innerHTML = (stale ? `<p class="ed-warn small">${icon("alert")} A edição mudou depois que estes vídeos foram gerados. Gere de novo para atualizar.</p>` : "") +
    (o.h ? card("h", o.h, `Vídeo 16:9 · ${p.name}`, false) : "") + (vs.length ? `<div class="ed-vfiles">${vs.join("")}</div>` : "");
}

// ------------------------------------------------------------------ ações
async function createProject() {
  const name = $("#new-name").value.trim() || `Projeto ${new Date().toLocaleDateString("pt-BR")}`;
  const id = newId();
  try {
    await mutate((d) => { d.items.push({ id, name, status: "draft", clips: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString() }); },
      `novo projeto ${id}`);
    $("#new-name").value = "";
    openProject(id);
  } catch (e) { failToast(e, createProject); }
}

function openProject(id) {
  if (state.cur !== id) { state.plan = null; state.want = null; state.vSel = 0; state.tab = "h"; player.stop(); }
  state.cur = id;
  history.replaceState(history.state, "", id ? `editor.html?p=${encodeURIComponent(id)}` : "editor.html");
  render();
  if (id) $("#proj-name").focus();
  scrollTo({ top: 0 });
}

async function closeProject() {
  await savePlan();
  player.stop();
  state.cur = null; state.plan = null; state.want = null;
  history.replaceState(history.state, "", "editor.html");
  render();
}

function moveIn(arr, i, d) {
  const j = i + d;
  if (j < 0 || j >= arr.length) return;
  [arr[i], arr[j]] = [arr[j], arr[i]];
}

async function onClipAction(b) {
  const p = proj(), cid = b.dataset.c, c = clipById(cid);
  if (!c) return;
  const act = b.dataset.act;
  try {
    if (act === "clip-up" || act === "clip-down") {
      await updateProj(p.id, (x) => { const i = x.clips.findIndex((y) => y.id === cid); moveIn(x.clips, i, act === "clip-up" ? -1 : 1); }, `ordem dos brutos de ${p.id}`);
    } else if (act === "clip-del") {
      if (!confirm(`Remover "${c.name}" do projeto?\n\nO arquivo é apagado do GitHub e os trechos dele saem da edição.`)) return;
      const up = state.up.get(cid);
      if (up) up.cancel = true;
      state.up.delete(cid);
      await updateProj(p.id, (x) => {
        const y = x.clips.find((z) => z.id === cid);
        if (!y) return;
        if (y.status === "ready" || y.raw || y.analysis) y.remove = true; // o worker apaga os arquivos
        else x.clips = x.clips.filter((z) => z.id !== cid);
      }, `remover bruto ${p.id}/${cid}`);
      if (state.plan) {
        state.plan.h.segments = state.plan.h.segments.filter((s) => s.clip !== cid);
        state.plan.h.removed = (state.plan.h.removed || []).filter((s) => s.clip !== cid);
        state.plan.v = state.plan.v.filter((s) => s.clip !== cid);
        changed();
      }
      poll();
    } else if (act === "retry-clip") {
      await updateProj(p.id, (x) => {
        const y = x.clips.find((z) => z.id === cid);
        if (y) Object.assign(y, { status: "uploaded", error: null });
        if (x.status !== "analyzing") Object.assign(x, { status: "analyze", error: null, step: "Na fila para medir os brutos" });
      }, `tentar de novo ${p.id}/${cid}`);
      poll();
    } else if (act === "retry-up") {
      const f = state.local.get(cid)?.file;
      if (f) uploadClip(p.id, cid, f);
    }
    render();
  } catch (e) { failToast(e, () => onClipAction(b)); }
}

function onSegInput(el) {
  const li = el.closest("[data-i]");
  const s = state.plan.h.segments[+li.dataset.i];
  const c = clipById(s.clip);
  const t = parseT(el.value);
  if (Number.isNaN(t)) { toast("Use minutos:segundos, como 1:23.5", true); el.value = fmtT(s[el.dataset.f]); return; }
  const max = c?.duration || Infinity;
  if (el.dataset.f === "start") s.start = clamp(t, 0, Math.min(max, s.end - 0.5));
  else s.end = clamp(t, s.start + 0.5, max);
  changed();
  renderPlan();
}

function onSegAction(b) {
  const li = b.closest("[data-i]");
  const i = +li.dataset.i, segs = state.plan.h.segments;
  switch (b.dataset.act) {
    case "seg-play": playH(+li.dataset.k); return;
    case "seg-up": moveIn(segs, i, -1); break;
    case "seg-down": moveIn(segs, i, 1); break;
    case "seg-keep": segs[i].keep = b.checked; break;
    case "seg-del": segs.splice(i, 1); break;
    default: return;
  }
  player.stop();
  changed();
  renderPlan();
}

function onShortInput(el) {
  const li = el.closest("[data-v]");
  const s = state.plan.v[+li.dataset.v];
  const f = el.dataset.vf;
  if (f === "title") s.title = el.value.trim();
  else if (f === "x" || f === "zoom") { s[f] = Number(el.value); vFrameStyle(s); }
  else {
    const t = parseT(el.value), max = clipById(s.clip)?.duration || Infinity;
    if (Number.isNaN(t)) { toast("Use minutos:segundos, como 1:23.5", true); el.value = fmtT(s[f]); return; }
    if (f === "start") s.start = clamp(t, 0, Math.min(max, s.end - 1));
    else s.end = clamp(t, s.start + 1, max);
    if (segLen(s) > 180) toast("Shorts do YouTube aceitam até 3 minutos; Reels até 90 s.", true);
    renderShorts();
  }
  changed();
}

function onShortAction(b) {
  const li = b.closest("[data-v]");
  if (!li) return;
  const i = +li.dataset.v;
  if (b.dataset.framing) {
    state.plan.v[i].framing = b.dataset.framing;
    if (b.dataset.framing === "crop" && state.plan.v[i].x == null) state.plan.v[i].x = 0.5;
    state.vSel = i;
    player.stop();
    changed();
    renderShorts();
    return;
  }
  if (b.dataset.act === "v-sel") { state.vSel = i; player.stop(); renderShorts(); return; }
  if (b.dataset.act === "v-del") {
    const [gone] = state.plan.v.splice(i, 1);
    state.want?.v.delete(gone.id);
    player.stop();
    changed();
    renderPlan();
  }
}

function openSegDialog(kind) {
  const ready = (proj().clips || []).filter((c) => c.status === "ready");
  if (!ready.length) return;
  const dlg = $("#seg-dlg");
  dlg.dataset.kind = kind;
  $("#seg-dlg-h").textContent = kind === "v" ? "Novo Short" : "Adicionar trecho";
  $("#sd-ok").textContent = kind === "v" ? "Criar Short" : "Adicionar";
  $("#sd-clip").innerHTML = ready.map((c, i) => `<option value="${esc(c.id)}">${i + 1}. ${esc(c.name)} (${fmtLen(c.duration)})</option>`).join("");
  // sugere o ponto em que a prévia está
  let at = 0;
  if (player.video && player.list[player.i]) { $("#sd-clip").value = player.list[player.i].clip; at = player.video.currentTime || 0; }
  $("#sd-start").value = fmtT(at);
  $("#sd-end").value = fmtT(at + (kind === "v" ? (state.plan?.opts?.slen || 45) : 20));
  dlg.showModal();
}

function onSegDialogClose() {
  const dlg = $("#seg-dlg");
  if (dlg.returnValue !== "ok") return;
  const c = clipById($("#sd-clip").value);
  let s = parseT($("#sd-start").value), e = parseT($("#sd-end").value);
  if (!c || Number.isNaN(s) || Number.isNaN(e) || e - s < 0.5) { toast("Confira o começo e o fim (o fim tem que vir depois do começo).", true); return; }
  s = clamp(s, 0, c.duration); e = clamp(e, s + 0.5, c.duration);
  if (dlg.dataset.kind === "v") {
    const n = { id: newId(), clip: c.id, start: s, end: e, reason: "Escolhido por você", framing: "blur", zoom: 1.2, x: 0.5, title: "", keep: true };
    state.plan.v.push(n);
    state.want?.v.add(n.id);
    state.vSel = state.plan.v.length - 1;
    state.tab = "v";
  } else {
    state.plan.h.segments.push({ id: newId(), clip: c.id, start: s, end: e, role: "conteudo", reason: "Escolhido por você", keep: true });
  }
  changed();
  renderPlan();
}

async function requestRender() {
  const p = proj();
  const want = state.want;
  const v = [...want.v].filter((id) => state.plan.v.some((s) => s.id === id));
  if (!(want.h && hSegs().length) && !v.length) { toast("Marque pelo menos um vídeo para gerar.", true); return; }
  for (const s of state.plan.v) if (!s.title) s.title = "";
  const plan = JSON.parse(JSON.stringify(state.plan));
  try {
    clearTimeout(state.saveTimer);
    await updateProj(p.id, (x) => {
      x.plan = plan;
      x.render = { ...(x.render || {}), status: "requested", want: { h: !!want.h && hSegs().length > 0, v }, requested_at: new Date().toISOString(), error: null, step: "Na fila do GitHub…" };
    }, `gerar vídeos de ${p.id}`);
    state.dirty = false;
    $("#save-state").textContent = "Salvo";
    toast("Pedido enviado. O GitHub corta e monta os vídeos; o 16:9 leva mais ou menos o tempo do vídeo final.");
    render();
    poll();
  } catch (e) { failToast(e, requestRender); }
}

async function sendToQueue(key) {
  const p = proj(), o = p.render?.outputs || {};
  const vertical = key.startsWith("v:");
  const out = vertical ? (o.v || []).find((x) => `v:${x.id}` === key) : o.h;
  if (!out) return;
  const vi = vertical ? (state.plan?.v || []).findIndex((s) => `v:${s.id}` === key) : -1;
  const title = (vertical ? (out.title || state.plan?.v?.[vi]?.title || `${p.name} #${vi + 1}`) : p.name).slice(0, 80);
  const itemId = newId();
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      let q = { items: [] }, sha = "";
      try {
        const [f, sent] = await Promise.all([gh(`/contents/${QUEUE_PATH}?ref=${BRANCH}&t=${Date.now()}`), readSent(gh, BRANCH)]);
        if (sent.data.items.some((i) => i.file_url === out.url)) throw new Error("Esse vídeo já foi enviado para a Bilibili.");
        q = JSON.parse(f.content ? b64decodeUtf8(f.content) : b64decodeUtf8((await gh(`/git/blobs/${f.sha}`)).content));
        sha = f.sha;
      } catch (e) { if (e.status !== 404) throw e; }
      q.items ||= [];
      if (!q.items.some((i) => i.file_url === out.url)) {
        q.items.push({
          id: itemId, url: out.url, file_url: out.url, thumb_url: out.thumb_url || null, origin: "editor",
          editor: { project: p.id, key }, status: "waiting", auto_approve: false, created_at: new Date().toISOString(),
          title, desc: title, tags: [], tid: 171, copyright: 1, cover: "youtube", publish_at: null,
          ...(vertical ? { kind: "short" } : {}),
          yt: { title, thumbnail: out.thumb_url || "", duration: out.duration, width: vertical ? 1080 : 1920, height: vertical ? 1920 : 1080 },
        });
      }
      try {
        const body = { message: `fila: vídeo do Editor na lista de espera (${title}) [skip ci]`, branch: BRANCH, content: b64encodeUtf8(JSON.stringify(q, null, 2) + "\n") };
        if (sha) body.sha = sha;
        await gh(`/contents/${QUEUE_PATH}`, { method: "PUT", body: JSON.stringify(body) });
        break;
      } catch (e) {
        if ((e.status !== 409 && e.status !== 422) || attempt === 5) throw e;
        await sleep(700 * (attempt + 1));
      }
    }
    await updateProj(p.id, (x) => { x.queued = { ...(x.queued || {}), [key]: itemId }; }, `${p.id} ${key} na fila`);
    toast("Na lista de espera da fila. Abra a Fila e clique em Subir para revisar título, tags e capa.", { action: { label: "Abrir a fila", fn: () => M.go("./") } });
    renderOut();
  } catch (e) { failToast(e, () => sendToQueue(key)); }
}

// ------------------------------------------------------------------ arquivos guardados no GitHub (apagar)
const STORE_TAGS = [["editor", "Editor de vídeos"], ["shorts", "Cortes p/ Shorts"]];
const SHORTS_JOBS = "shorts/jobs.json";

async function listAssets(tag) {
  let rel;
  try { rel = await gh(`/releases/tags/${tag}`); } catch (e) { if (e.status === 404) return []; throw e; }
  const out = [];
  for (let page = 1; ; page++) {
    const got = await gh(`/releases/${rel.id}/assets?per_page=100&page=${page}`);
    out.push(...got.map((a) => ({ id: a.id, name: a.name, size: a.size, url: a.browser_download_url, at: a.created_at, tag })));
    if (got.length < 100) return out;
  }
}

/** O que é cada arquivo do editor, pelo nome: <projeto>-<bruto>-bruto|previa|capa, <projeto>-final-16x9-…, <projeto>-short-<id>-… */
function describeAsset(a) {
  if (a.tag !== "editor") return { group: `shorts`, label: a.name, kind: /\.mp4$/i.test(a.name) ? "Corte" : "Arquivo" };
  const pid = a.name.split("-")[0];
  const p = state.data.items.find((x) => x.id === pid);
  const rest = a.name.slice(pid.length + 1);
  const clip = (p?.clips || []).find((c) => rest.startsWith(`${c.id}-`));
  const jpg = /\.jpg$/i.test(a.name);
  let kind = "Arquivo";
  if (/^final-16x9/.test(rest)) kind = jpg ? "Capa do vídeo 16:9" : "Vídeo 16:9 pronto";
  else if (/^short-/.test(rest)) kind = jpg ? "Capa do Short" : "Short 9:16 pronto";
  else if (/-bruto/.test(rest)) kind = "Original (bruto)";
  else if (/-previa\.mp4$/.test(rest)) kind = "Prévia leve";
  else if (/-capa\.jpg$/.test(rest)) kind = "Miniatura do bruto";
  return { group: `editor:${pid}`, groupName: p ? p.name : "Projeto já excluído", label: clip ? `${kind} · ${clip.name}` : kind, kind };
}

/** Tira das listas do site (editor e cortes) os links dos arquivos apagados. */
async function forgetUrls(urls) {
  const gone = new Set(urls.filter(Boolean));
  if (!gone.size) return;
  const touchesEditor = state.data.items.some((p) => JSON.stringify(p).split('"').some((x) => gone.has(x)));
  if (touchesEditor) {
    await mutate((d) => {
      for (const p of d.items) {
        for (const c of p.clips || []) {
          if ((c.raw || []).some((a) => gone.has(a.url))) { c.raw = null; c.raw_expired = true; }
          if (gone.has(c.proxy_url)) c.proxy_url = null;
          if (gone.has(c.poster_url)) c.poster_url = null;
        }
        const o = p.render?.outputs;
        if (!o) continue;
        if (o.h && gone.has(o.h.url)) o.h = null;
        else if (o.h && gone.has(o.h.thumb_url)) o.h.thumb_url = null;
        o.v = (o.v || []).filter((x) => !gone.has(x.url));
        o.v.forEach((x) => { if (gone.has(x.thumb_url)) x.thumb_url = null; });
        if (!o.h && !o.v.length && p.render.status === "done") p.render.status = null;
      }
    }, `apagar ${gone.size} arquivo(s)`);
  }
  // Cortes p/ Shorts: o corte volta para "sugerido" quando todos os arquivos dele somem
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const f = await gh(`/contents/${SHORTS_JOBS}?ref=${BRANCH}&t=${Date.now()}`);
      const text = f.content ? b64decodeUtf8(f.content) : b64decodeUtf8((await gh(`/git/blobs/${f.sha}`)).content);
      if (![...gone].some((u) => text.includes(u))) return;
      const data = JSON.parse(text);
      for (const j of data.items || []) for (const c of j.clips || []) {
        if (c.files) for (const [fmt, x] of Object.entries(c.files)) if (gone.has(x?.url)) delete c.files[fmt];
        if (gone.has(c.file_url)) { c.file_url = null; c.file_size = null; }
        if (c.files && !Object.keys(c.files).length) c.files = null;
        if (gone.has(c.original?.url)) c.original = null;
        if (c.status === "done" && !c.file_url && !c.files) c.status = "suggested";
      }
      try {
        await gh(`/contents/${SHORTS_JOBS}`, { method: "PUT", body: JSON.stringify({ message: `shorts: ${gone.size} arquivo(s) apagado(s) pelo site`, branch: BRANCH, sha: f.sha,
          content: b64encodeUtf8(JSON.stringify(data, null, 2) + "\n") }) });
        return;
      } catch (e) { if (e.status !== 409 && e.status !== 422) throw e; await sleep(700 * (attempt + 1)); }
    }
  } catch (e) { if (e.status !== 404) throw e; }
}

/** Vídeos na fila que ainda não subiram e dependem desses arquivos. */
async function queueUsing(urls) {
  try {
    const f = await gh(`/contents/${QUEUE_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const q = JSON.parse(f.content ? b64decodeUtf8(f.content) : b64decodeUtf8((await gh(`/git/blobs/${f.sha}`)).content));
    return (q.items || []).filter((i) => i.file_url && urls.includes(i.file_url) && i.status !== "done");
  } catch (_) { return []; }
}

async function deleteAssets(list, what) {
  if (!list.length) return false;
  const size = list.reduce((t, a) => t + (a.size || 0), 0);
  const inQueue = await queueUsing(list.map((a) => a.url));
  if (!confirm(`Apagar ${what} (${fmtBytes(size)}) do GitHub?\n\nNão dá para desfazer.` +
    (inQueue.length ? `\n\nAtenção: ${inQueue.length} vídeo(s) na fila ainda não subiram para a Bilibili e usam este arquivo. Eles vão falhar se você apagar.` : ""))) return false;
  let done = 0;
  for (const a of list) {
    try { await gh(`/releases/assets/${a.id}`, { method: "DELETE" }); done++; } catch (e) { if (e.status === 404) done++; else toast(`Não apagou ${a.name}: ${e.message}`, true); }
  }
  await forgetUrls(list.map((a) => a.url));
  toast(`${done} arquivo(s) apagado(s), ${fmtBytes(size)} liberados.`);
  return true;
}

async function loadStorage() {
  const box = $("#store-list");
  box.innerHTML = `<p class="muted small">${icon("spinner")} Lendo os arquivos…</p>`;
  try {
    const lists = await Promise.all(STORE_TAGS.map(([t]) => listAssets(t)));
    state.assets = lists.flat();
    let branch = false;
    try { await gh(`/git/ref/heads/${UP_BRANCH}`); branch = true; } catch (_) { /* não existe */ }
    state.upBranch = branch;
    renderStorage();
  } catch (e) { box.innerHTML = `<p class="ed-err small">${esc(e.message)}</p>`; }
}

function renderStorage() {
  const all = state.assets || [];
  const total = all.reduce((t, a) => t + a.size, 0);
  $("#store-sum").textContent = all.length ? `${all.length} arquivo(s) · ${fmtBytes(total)}` : "";
  const groups = new Map();
  for (const a of all) {
    const d = describeAsset(a);
    const g = groups.get(d.group) || { name: d.group === "shorts" ? "Cortes p/ Shorts" : d.groupName, items: [] };
    g.items.push({ ...a, label: d.label });
    groups.set(d.group, g);
  }
  $("#store-list").innerHTML = (all.length ? [...groups.entries()].map(([key, g]) => {
    const size = g.items.reduce((t, a) => t + a.size, 0);
    return `<details class="ed-sgroup"><summary><b>${esc(g.name)}</b> <span class="muted small">${g.items.length} arquivo(s) · ${fmtBytes(size)}</span>
        <button class="ghost small danger" type="button" data-sdel-group="${esc(key)}">${icon("trash")}Apagar todos</button></summary>
      <ul class="ed-slist">${g.items.sort((a, b) => b.size - a.size).map((a) => `<li><a href="${esc(a.url)}" target="_blank" rel="noopener" class="ed-sname" title="${esc(a.name)}">${esc(a.label)}</a>
        <span class="muted small">${fmtBytes(a.size)} · ${timeHtml(a.at, fmtAgo(a.at))}</span>
        <button class="ghost small icon-only danger" type="button" data-sdel="${a.id}" aria-label="Apagar ${esc(a.label)}">${icon("trash")}</button></li>`).join("")}</ul></details>`;
  }).join("") : `<p class="muted small">Nenhum vídeo guardado no GitHub agora.</p>`) +
    (state.upBranch ? `<p class="muted small">Também existe a branch temporária <b>${UP_BRANCH}</b> com pedaços de envios. Ela some sozinha quando os envios terminam.</p>` : "");
  state.storeGroups = groups;
}

// ------------------------------------------------------------------ atualização
const busy = (p) => !!p.delete || ["analyze", "analyzing"].includes(p.status) || ["requested", "rendering"].includes(p.render?.status) ||
  (p.clips || []).some((c) => c.remove || c.status === "processing");

async function refresh() {
  try {
    if (await loadData()) {
      cachePut("editor", state.data);
      const p = proj();
      if (p && !state.dirty && p.plan && state.plan && p.plan.made_at !== state.plan.made_at) state.plan = JSON.parse(JSON.stringify(p.plan));
      if (p) {
        $("#proj-badge").innerHTML = statusBadge(p);
        renderClips();
        renderOut();
        const ready = (p.clips || []).some((c) => c.status === "ready");
        if (ready && ($("#sug").classList.contains("hidden") || !state.plan)) renderSug();
        else if (state.plan) { $("#v-count").textContent = (state.plan.v || []).length; }
      } else render();
    }
  } catch (e) { failToast(e, refresh); }
}

function poll() {
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    await refresh();
    if (state.data.items.some(busy) || state.up.size) poll();
  }, 8000);
}

async function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || "";
  state.token = localStorage.getItem("yt2bili.token") || "";
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  $("#link-release").href = `https://github.com/${state.repo}/releases/tag/editor`;
  if (!(state.repo && state.token)) { render(); return; }

  $("#new-go").onclick = createProject;
  $("#new-name").addEventListener("keydown", (e) => { if (e.key === "Enter") createProject(); });
  $("#projects").addEventListener("click", (e) => { const a = e.target.closest("[data-open]"); if (a) openProject(a.dataset.open); });
  $("#projects").addEventListener("keydown", (e) => { const a = e.target.closest("[data-open]"); if (a && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openProject(a.dataset.open); } });
  $("#proj-back").onclick = closeProject;
  const rename = async (name) => {
    const p = proj();
    if (!p || !name?.trim()) return;
    try { await updateProj(p.id, (x) => { x.name = name.trim().slice(0, 80); }, `renomear ${p.id}`); render(); } catch (e) { failToast(e, () => rename(name)); }
  };
  $("#proj-rename").onclick = () => rename(prompt("Nome do projeto", proj().name || ""));
  $("#proj-del").onclick = async () => {
    const p = proj();
    if (!confirm(`Excluir o projeto "${p.name}"?\n\nOs brutos, as prévias e os vídeos gerados são apagados do GitHub. Vídeos já mandados para a fila continuam lá.`)) return;
    try {
      state.up.forEach((u) => { u.cancel = true; });
      await updateProj(p.id, (x) => { x.delete = true; }, `excluir ${p.id}`);
      state.dirty = false;
      await closeProject();
      toast("Projeto sendo excluído. Os arquivos somem em alguns minutos.");
      poll();
    } catch (e) { failToast(e, () => $("#proj-del").click()); }
  };

  // brutos
  $("#raw-files").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
  const drop = $("#drop");
  ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, () => drop.classList.remove("over")));
  drop.addEventListener("drop", (e) => { e.preventDefault(); addFiles(e.dataTransfer.files); });
  $("#raw-url-go").onclick = addLink;
  $("#raw-url").addEventListener("keydown", (e) => { if (e.key === "Enter") addLink(); });
  $("#clips").addEventListener("click", (e) => { const b = e.target.closest("button[data-act]"); if (b) onClipAction(b); });
  $("#clips").addEventListener("change", (e) => {
    const inp = e.target.closest("[data-resume]");
    if (!inp || !inp.files[0]) return;
    const c = clipById(inp.dataset.resume), f = inp.files[0];
    if (c.name !== f.name || c.size !== f.size) { toast(`Esse não é o mesmo arquivo (esperava "${c.name}", ${fmtBytes(c.size)}).`, true); return; }
    setLocal(c.id, f);
    uploadClip(state.cur, c.id, f);
  });

  // sugestão
  $("#sug-redo").onclick = () => { if (!state.plan || confirm("Sugerir de novo? As mudanças que você fez nos trechos e Shorts se perdem.")) makeSuggestion(); };
  $("#sug-sum").addEventListener("click", (e) => { if (e.target.closest("[data-act=redo]")) makeSuggestion(); });
  const setOpt = (k, v) => {
    const o = { ...(state.plan?.opts || DEFAULT_OPTS), [k]: v };
    makeSuggestion(o);
  };
  $("#opt-target").addEventListener("click", (e) => { const b = e.target.closest("[data-target]"); if (b) setOpt("target", +b.dataset.target); });
  $("#opt-shorts").addEventListener("click", (e) => { const b = e.target.closest("[data-shorts]"); if (b) { state.want = null; setOpt("shorts", +b.dataset.shorts); } });
  $("#opt-slen").addEventListener("click", (e) => { const b = e.target.closest("[data-slen]"); if (b) { state.want = null; setOpt("slen", +b.dataset.slen); } });
  $("#opt-hook").addEventListener("change", (e) => setOpt("hook", e.target.checked));
  $("#tab-h").onclick = () => { state.tab = "h"; player.stop(); renderTab(); tickH(); };
  $("#tab-v").onclick = () => { state.tab = "v"; player.stop(); renderTab(); showVFrame(); };

  // prévia 16:9
  $("#h-play").onclick = () => {
    if (player.video === $("#pv-h") && player.playing) return player.pause();
    if (player.video === $("#pv-h") && player.elapsed() > 0 && player.list.length) { player.list = hSegs(); return player.load(player.i, player.video.currentTime - player.list[player.i].start); }
    playH(0);
  };
  $("#h-prev").onclick = () => playH(Math.max(0, (player.video === $("#pv-h") ? player.i : 0) - 1));
  $("#h-next").onclick = () => playH(Math.min(hSegs().length - 1, (player.video === $("#pv-h") ? player.i : -1) + 1));
  $("#h-timeline").addEventListener("click", (e) => { const b = e.target.closest("[data-i]"); if (b) playH(+b.dataset.i); });
  $("#h-segs").addEventListener("change", (e) => {
    if (e.target.matches("input[data-f]")) onSegInput(e.target);
    else if (e.target.matches("[data-act=seg-keep]")) onSegAction(e.target);
  });
  $("#h-segs").addEventListener("click", (e) => { const b = e.target.closest("button[data-act]"); if (b) onSegAction(b); });
  $("#h-add").onclick = () => openSegDialog("h");

  // Shorts
  $("#v-play").onclick = () => (player.video === $("#pv-v") && player.playing ? player.pause() : playV());
  $("#v-list").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) onShortAction(b); });
  $("#v-list").addEventListener("change", (e) => { if (e.target.matches("[data-vf]") && e.target.type !== "range") onShortInput(e.target); });
  $("#v-list").addEventListener("input", (e) => {
    if (!e.target.matches("input[type=range][data-vf]")) return;
    const i = +e.target.closest("[data-v]").dataset.v;
    if (i !== state.vSel) { state.vSel = i; document.querySelectorAll("#v-list [data-v]").forEach((li) => li.classList.toggle("sel", +li.dataset.v === i)); showVFrame(); }
    onShortInput(e.target);
  });
  $("#v-add").onclick = () => openSegDialog("v");
  $("#v-safe-on").addEventListener("change", (e) => $("#v-safe").classList.toggle("hidden", !e.target.checked));
  $("#seg-dlg").addEventListener("close", onSegDialogClose);

  // gerar
  $("#out-want").addEventListener("change", (e) => {
    const k = e.target.dataset.want;
    if (!k) return;
    if (k === "h") state.want.h = e.target.checked;
    else e.target.checked ? state.want.v.add(k) : state.want.v.delete(k);
  });
  $("#out-go").onclick = requestRender;
  $("#out-files").addEventListener("click", (e) => { const b = e.target.closest("[data-act=queue]"); if (b) { b.disabled = true; sendToQueue(b.dataset.key); } });
  $("#out-files").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act=out-del]");
    if (!b) return;
    const p = proj(), o = p.render?.outputs || {}, key = b.dataset.key;
    const out = key === "h" ? o.h : (o.v || []).find((x) => `v:${x.id}` === key);
    if (!out) return;
    try {
      const assets = (await listAssets("editor")).filter((a) => a.url === out.url || a.url === out.thumb_url);
      if (!assets.length) { await forgetUrls([out.url, out.thumb_url]); render(); return; }
      if (await deleteAssets(assets, key === "h" ? "o vídeo 16:9" : "este Short")) render();
    } catch (err) { toast(err.message, true); }
  });

  // arquivos guardados no GitHub
  $("#store").addEventListener("toggle", () => { if ($("#store").open && !state.assets) loadStorage(); });
  $("#store-refresh").onclick = (e) => { e.preventDefault(); loadStorage(); };
  $("#store-list").addEventListener("click", async (e) => {
    const one = e.target.closest("[data-sdel]"), grp = e.target.closest("[data-sdel-group]");
    if (!one && !grp) return;
    e.preventDefault();
    let list, what;
    if (one) { const a = state.assets.find((x) => String(x.id) === one.dataset.sdel); list = [a]; what = `"${describeAsset(a).label}"`; }
    else { const g = state.storeGroups.get(grp.dataset.sdelGroup); list = g.items; what = `os ${list.length} arquivo(s) de "${g.name}"`; }
    try {
      if (await deleteAssets(list.filter(Boolean), what)) { await loadStorage(); render(); }
    } catch (err) { toast(err.message, true); }
  });

  $("#btn-run").onclick = async () => {
    try {
      await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
      toast("Processamento disparado. Começa em alguns segundos.");
      poll();
    } catch (e) { failToast(e, () => $("#btn-run").click()); }
  };
  addEventListener("beforeunload", (e) => {
    if (state.up.size || state.dirty) { savePlan(); e.preventDefault(); e.returnValue = ""; }
  });

  const cached = cacheGet("editor");
  if (cached) state.data = cached;
  const pre = new URLSearchParams(location.search).get("p");
  // Sem nada guardado o projeto do endereço ainda não existe aqui: espera a leitura para abrir
  if (state.data.items.some((p) => p.id === pre)) state.cur = pre;
  render();
  await refresh();
  if (pre && !cached) state.cur = pre;
  render();
  const showStore = () => { if (location.hash === "#arquivos" && !state.cur) { $("#store").open = true; $("#store").scrollIntoView(); } };
  showStore();
  addEventListener("hashchange", showStore); // "Apagar arquivos" no menu, já dentro do Editor
  if (state.data.items.some(busy)) poll();
}

init();
