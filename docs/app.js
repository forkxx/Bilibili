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
  waiting: ["Na espera", "draft", "clock"],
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
  repo: "", token: "", queue: { items: [] }, sha: null, editing: null, coverFile: null, coverReading: null, progress: null, shorts: [],
  loaded: false, filter: localStorage.getItem("yt2bili.filter") || "active",
  view: localStorage.getItem("vitrine.view") || "list",
  raw: { items: [] },      // fila como está no GitHub
  saving: [],              // ações sendo gravadas agora (continuam valendo na tela)
  pending: [],             // ações com "Desfazer" que ainda não foram gravadas
  selected: new Set(),     // vídeos marcados para ações em lote
};
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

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
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : (item.yt?.thumbnail || "");
}

function ytThumbMax(item) {
  if (item.yt?.thumbnail) return item.yt.thumbnail;
  const id = youtubeId(item.url);
  return id ? `https://i.ytimg.com/vi/${id}/maxresdefault.jpg` : "";
}

/** Carrega a imagem sem CORS só para saber o tamanho real (o YouTube devolve 120×90 quando a resolução não existe). */
function probeImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 120 ? img.naturalWidth : 0);
    img.onerror = () => resolve(0);
    img.src = url;
  });
}

/** Baixa a imagem como arquivo: direto, ou por um proxy de imagens com CORS (o i.ytimg.com não libera fetch do navegador). */
async function fetchImageBlob(url) {
  const tries = [url, `https://wsrv.nl/?url=${encodeURIComponent(url.replace(/^https?:\/\//, ""))}`];
  for (const u of tries) {
    try {
      const res = await fetch(u, { cache: "no-store" });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (blob.size > 2000 && blob.type.startsWith("image/")) return blob;
    } catch (_) { /* tenta a próxima */ }
  }
  return null;
}

/** Baixa a thumb escolhida (a enviada ou a do YouTube na maior resolução que existir). */
async function downloadCover() {
  const it = state.editing;
  if (!it) return;
  const btn = $("#ed-cover-download");
  const id = it.yt?.id || youtubeId(it.url);
  const base = (id || "thumb").replace(/[^\w-]/g, "");
  const custom = radio("ed-cover") === "custom";
  if (custom && state.coverFile) return saveBlob(state.coverFile, state.coverFile.name || `${base}-thumb.jpg`);

  let urls = [];
  const zh = radio("ed-cover") === "zh" && typeof zhCoverPath === "function" ? zhCoverPath() : null;
  if (zh) urls = [repoFileUrl(zh)];
  else if (custom && it.cover && !["youtube", "none"].includes(it.cover)) urls = [repoFileUrl(it.cover)];
  else {
    if (id) urls = ["maxresdefault.jpg", "sddefault.jpg", "hqdefault.jpg"].map((f) => `https://i.ytimg.com/vi/${id}/${f}`);
    if (it.yt?.thumbnail && !urls.includes(it.yt.thumbnail)) urls.unshift(it.yt.thumbnail);
  }
  if (!urls.length) return toast("Não achei a thumb deste vídeo.", true);

  btn.disabled = true;
  const label = btn.lastChild.textContent;
  btn.lastChild.textContent = "Baixando…";
  try {
    // Descobre a maior que existe de fato antes de baixar
    let best = urls[0];
    if (urls.length > 1) {
      const sizes = await Promise.all(urls.map(probeImage));
      const i = sizes.findIndex((w) => w > 0);
      if (i >= 0) best = urls[i];
    }
    const blob = await fetchImageBlob(best);
    if (blob) {
      const ext = (blob.type.split("/")[1] || "jpg").replace("jpeg", "jpg").split(/[;+]/)[0];
      return saveBlob(blob, `${base}-thumb.${ext}`);
    }
    // Último recurso: abrir a imagem (precisa de um clique novo, senão o navegador bloqueia a aba)
    toast("Não deu para baixar direto.", { action: { label: "Abrir imagem", fn: () => window.open(best, "_blank", "noopener") } });
  } finally {
    btn.disabled = false;
    btn.lastChild.textContent = label;
  }
}

function saveBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast("Thumb baixada.");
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
  const res = await ghFetch(`https://api.github.com/repos/${state.repo}${path}`, {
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

/** A fila inteira, juntando o que falta (queue.json) e os enviados (sent.json). `live` e `sent` = o que está em cada arquivo. */
async function fetchQueue() {
  const [data, sent] = await Promise.all([gh(`/contents/${QUEUE_PATH}?ref=${BRANCH}&t=${Date.now()}`), readSent(gh, BRANCH)]);
  const live = JSON.parse(b64decodeUtf8(data.content));
  live.items ||= [];
  state.sizes = { fila: data.size || 0, enviados: sent.size };
  return { q: joinQueue(live, sent.data), sha: data.sha, live, sent: sent.data };
}

/** O enviado voltou a dar trabalho (enviar de novo, conferir a análise, outra plataforma): sai de sent.json. */
const needsWork = (i) => i.status !== "done" || !!i.review?.recheck || Object.values(i.targets || {}).some((t) => ["pending", "uploading"].includes(t?.status));

/** Grava em sent.json só o que mudou nele, sobre a versão mais nova. */
async function saveSent(set, drop, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { data, sha } = await readSent(gh, BRANCH);
    if (!sha) return;
    const items = data.items.filter((i) => !drop.has(i.id)).map((i) => set.get(i.id) || i);
    if (same(items, data.items)) return;
    try {
      await gh(`/contents/${SENT_PATH}`, { method: "PUT", body: JSON.stringify({ message: message.replace(SKIP_RX, "") + NO_RUN, branch: BRANCH, sha,
        content: b64encodeUtf8(JSON.stringify({ ...data, items }, null, 2) + "\n") }) });
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar os enviados. Tente de novo.");
}

const outbox = makeOutbox("fila"); // mudanças feitas sem internet

/** Cópia da fila com as ações ainda não gravadas (as que têm "Desfazer") já aplicadas. */
function withPending(raw) {
  const q = outbox.apply(structuredClone(raw));
  for (const p of [...state.saving, ...state.pending]) { try { p.fn(q); } catch (_) { /* vale na hora de gravar */ } }
  return q;
}

async function loadQueue() {
  const { q, sha } = await fetchQueue();
  state.raw = q;
  state.sha = sha;
  state.queue = withPending(q);
  return state.queue;
}

/** Mudança que não dá trabalho ao servidor (pôr na espera, tirar, dispensar aviso): só grava a lista, sem ligar nada. */
const NO_RUN = " [skip ci]";

/** Grava uma mudança na fila. Sem internet, guarda neste aparelho e manda quando a conexão voltar.
 * `run: false` = o servidor não precisa começar por causa dela. `onSaved` roda assim que gravou, antes de redesenhar. */
async function mutateQueue(fn, message, { run = true, onSaved } = {}) {
  if (!run) message += NO_RUN;
  try {
    await mutateQueueNow(fn, message, onSaved);
  } catch (e) {
    if (!isOffline(e) || !state.raw.items?.length) throw e;
    const before = outbox.apply(structuredClone(state.raw));
    const after = structuredClone(before);
    fn(after);
    outbox.add(before, after, message);
    onSaved?.();
    state.queue = withPending(state.raw);
    render();
    setTimeout(() => toast(OUTBOX_MSG), 30); // por cima do aviso de quem chamou
  }
}

/** Manda o que ficou guardado sem internet. */
async function flushOutbox() {
  if (!outbox.size() || state.flushing) return;
  state.flushing = true;
  try {
    const r = await outbox.flush(mutateQueueNow);
    if (r) toast(`${r.sent === 1 ? "A mudança feita" : `As ${r.sent} mudanças feitas`} sem internet já ${r.sent === 1 ? "foi enviada" : "foram enviadas"}.`
      + (r.skipped ? ` ${r.skipped === 1 ? "1 vídeo tinha" : `${r.skipped} vídeos tinham`} mudado nesse meio-tempo e ficou como estava.` : ""));
  } catch (e) { if (!isOffline(e)) toast(e.message, true); } finally { state.flushing = false; }
}

/** Lê a fila mais recente, aplica `fn` e grava. Repete em caso de conflito. */
async function mutateQueueNow(fn, message, onSaved) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { q, sha, live, sent } = await fetchQueue();
    const was = JSON.stringify(live);
    const liveIds = new Set(live.items.map((i) => i.id));
    const old = new Map(sent.items.filter((i) => !liveIds.has(i.id)).map((i) => [i.id, JSON.stringify(i)])); // só em sent.json
    fn(q);
    // Quem só existe em sent.json continua lá, a não ser que volte a dar trabalho
    const stays = (i) => old.has(i.id) && !needsWork(i);
    const rest = { ...q, items: q.items.filter((i) => !stays(i)) };
    const kept = q.items.filter(stays), keptIds = new Set(kept.map((i) => i.id));
    const set = new Map(kept.filter((i) => JSON.stringify(i) !== old.get(i.id)).map((i) => [i.id, i]));
    const all = new Set(q.items.map((i) => i.id));
    const drop = new Set(sent.items.map((i) => i.id).filter((id) => (old.has(id) ? !keptIds.has(id) : !all.has(id))));
    const onlySent = (set.size || drop.size) && JSON.stringify(rest) === was;
    try {
      // A fila primeiro: se parar no meio, o vídeo fica nos dois arquivos (vale o da fila), nunca em nenhum
      if (!onlySent) {
        const res = await gh(`/contents/${QUEUE_PATH}`, {
          method: "PUT",
          body: JSON.stringify({ message, branch: BRANCH, sha, content: b64encodeUtf8(JSON.stringify(rest, null, 2) + "\n") }),
        });
        state.sha = res.content.sha;
      }
      if (set.size || drop.size) await saveSent(set, drop, message);
      state.raw = q;
      onSaved?.();
      state.queue = withPending(q);
      render();
      renderCatalog(); // a lista de vídeos das playlists marca o que acabou de entrar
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

// ------------------------------------------------------------------ vídeos que já estão na conta da Bilibili
// data/bilibili.json é gravado pelo workflow (worker/bili_list.py) com a lista de envios da conta,
// inclusive os feitos por fora da Vitrine. Reconhece pelo link do YouTube (fonte/descrição) ou pelo título.
const BILI_LIST_PATH = "data/bilibili.json";
const BILI_LIST_EVERY = 5 * 60 * 1000;
const bili = { byVid: new Map(), byBv: new Map(), byTitle: new Map(), checkedAt: null, count: 0, loadedAt: 0 };

// Prefixo do jogo (gamePrefix, stripGamePrefix): em prefixos.js, carregado antes deste arquivo.

/** Igual ao norm_title do worker: sem o prefixo do jogo, primeiros 50 caracteres, sem espaços, pontuação e maiúsculas. */
function normTitle(t) {
  return Array.from(stripGamePrefix(t)).slice(0, 50).join("").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

async function loadBiliList(force = false) {
  if (!force && Date.now() - bili.loadedAt < BILI_LIST_EVERY) return;
  bili.loadedAt = Date.now();
  try {
    const f = await gh(`/contents/${BILI_LIST_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const raw = f.content ? b64decodeUtf8(f.content)
      : await (await fetch(repoFileUrl(BILI_LIST_PATH) + `?t=${Date.now()}`, { cache: "no-store" })).text(); // > 1 MB
    setBiliList(JSON.parse(raw));
  } catch (_) { /* ainda não existe: o workflow cria na próxima execução */ }
}

function setBiliList(data) {
  bili.byVid.clear();
  bili.byBv.clear();
  bili.byTitle.clear();
  for (const v of data?.videos || []) {
    for (const id of v.yt || []) if (!bili.byVid.has(id)) bili.byVid.set(id, v.bv);
    const n = normTitle(v.title); // não usa v.n: pode ter sido gravado com a regra antiga
    const entry = { bv: v.bv, dur: v.duration || 0, title: v.title || "" };
    bili.byBv.set(v.bv, entry);
    if (n) bili.byTitle.set(n, [...(bili.byTitle.get(n) || []), entry]);
  }
  bili.checkedAt = data?.checked_at || null;
  bili.count = data?.count ?? (data?.videos || []).length;
  bili.raw = data;
}

/** Procura o vídeo na conta da Bilibili, pelo ID do YouTube ou pelo título. Partidas da mesma série (J1, J2...) têm
 * títulos quase iguais: a duração e o número da partida dizem se é o mesmo vídeo (`bv`) ou só um parecido (`near`). */
function biliLook(vid, titles, dur) {
  if (vid && bili.byVid.has(vid)) return { bv: bili.byVid.get(vid), near: null };
  let near = null;
  const numbered = titles.find((t) => matchNo(t) !== null); // o título cortado pode ter perdido o J1/J2/J3
  for (const t of titles) {
    const n = normTitle(t);
    for (const b of (n && bili.byTitle.get(n)) || []) {
      if (!otherMatch(numbered || t, dur, b.title, b.dur)) return { bv: b.bv, near: null };
      near ||= b;
    }
  }
  return { bv: null, near };
}
const biliMatch = (vid, ...titles) => biliLook(vid, titles).bv;
const biliMatchDur = (vid, title, dur) => biliLook(vid, [title], dur).bv;

const itemDur = (i) => i.yt?.duration || i.dur || 0;
const itemTitles = (i) => {
  const vid = i.yt?.id || youtubeId(i.url);
  return [i.yt?.title, i.full_title, vid && oembedTitles.get(vid), i.title].filter(Boolean); // o inteiro antes do cortado
};

/** BV que o servidor marcou como repetido, a não ser que a duração ou o J1/J2/J3 mostrem que é outra partida. */
function dupOf(i) {
  if (!i.dup_bvid || i.force_reupload) return i.dup_bvid || null;
  const b = bili.byBv.get(i.dup_bvid);
  return b && otherMatch(itemTitles(i)[0], itemDur(i), b.title, b.dur) ? null : i.dup_bvid;
}

/** Item ainda não enviado pela Vitrine, mas que já está na conta da Bilibili: devolve o BV. */
const BILI_CHECK = ["waiting", "new", "draft", "ready", "error"];
function onBili(i) {
  if (!BILI_CHECK.includes(i.status) || i.force_reupload) return null;
  if (dupOf(i)) return i.dup_bvid;
  const bv = biliLook(i.yt?.id || youtubeId(i.url), itemTitles(i), itemDur(i)).bv;
  // Partidas da mesma série têm o mesmo título na Bilibili: um BV que já é de outro item não serve
  return bv && state.queue.items.some((o) => o.id !== i.id && o.bvid === bv) ? null : bv;
}

/** Vídeo da conta que se parece com este, para comparar lado a lado: { bv, dur, title, same }. */
function biliTwin(i) {
  if (!BILI_CHECK.includes(i.status) || i.force_reupload) return null;
  const bv = onBili(i);
  if (bv) { const b = bili.byBv.get(bv); return b ? { ...b, same: true } : null; }
  const b = (i.dup_bvid && bili.byBv.get(i.dup_bvid)) || biliLook(null, itemTitles(i), itemDur(i)).near;
  return b ? { ...b, same: false } : null;
}

/** "Este vídeo 20:23 | Na Bilibili 23:24" e o que isso quer dizer. */
function twinHtml(i) {
  const b = biliTwin(i);
  if (!b) return "";
  const mine = itemDur(i), a = matchNo(itemTitles(i)[0]), z = matchNo(b.title);
  const why = b.same ? (mine && b.dur ? "Mesmo título e mesma duração: parece o mesmo vídeo." : "Mesmo título. Confira antes de subir.")
    : mine && b.dur && Math.abs(mine - b.dur) > BILI_DUR_TOL ? "Durações diferentes: é outra partida, pode subir."
      : `Este é o J${a} e o da Bilibili é o J${z}: pode subir.`;
  const thumb = ytThumb(i);
  return `<div class="twin${b.same ? " same" : ""}">
      <div><span class="muted small">Este vídeo</span>${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy">` : ""}<b>${mine ? fmtDuration(mine) : "duração ainda não lida"}</b><span class="small">${esc(gamePrefix(itemTitles(i)[0] || ""))}</span></div>
      <div><span class="muted small">Na Bilibili (${bvLink(b.bv)})</span><b>${b.dur ? fmtDuration(b.dur) : "duração não informada"}</b><span class="small">${esc(b.title)}</span></div>
      <p class="small">${icon(b.same ? "alert" : "check")}${why}</p>
    </div>`;
}

const bvLink = (bv) => `<a href="https://www.bilibili.com/video/${esc(bv)}" target="_blank" rel="noopener">${esc(bv)}</a>`;

/** Marca como já enviados (status "done" com o BV) os vídeos que já estão na Bilibili. */
function markSent(ids) {
  ids = [].concat(ids);
  const bvs = new Map(state.queue.items.filter((i) => ids.includes(i.id)).map((i) => [i.id, onBili(i)]));
  later((q) => {
    for (const it of q.items) {
      if (!ids.includes(it.id) || it.status === "uploading" || it.status === "done") continue;
      const bv = bvs.get(it.id);
      Object.assign(it, { status: "done", error: null, step: null, auto_approve: false, dup_bvid: null,
        bvid: bv && bv !== "?" ? bv : it.bvid || null, sent_outside: true, updated_at: new Date().toISOString() });
    }
  }, `fila: ${ids.length === 1 ? ids[0] : `${ids.length} vídeos`} já estão na Bilibili -> done`,
  ids.length === 1 ? "Marcado como enviado. Está em Enviados." : `${ids.length} vídeos marcados como enviados. Estão em Enviados.`, { run: false });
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
  M.go(`shorts.html#job-${encodeURIComponent(job.id)}`);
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
    <div class="progress slim ${esc(p.phase || "")}">
      <div class="progress-label"><strong>${esc(p.label || "")}</strong> <span>${esc(bits.join(" · "))}</span></div>
      <div class="progress-track"><div class="progress-fill${pct === null ? " indeterminate" : ""}" style="width:${pct === null ? 100 : pct}%"></div></div>
    </div>`;
}

async function loadRuns() {
  try {
    const data = await gh(`/actions/workflows/${WORKFLOW}/runs?per_page=3`);
    const runs = data.workflow_runs || [];
    state.runs = runs;
    state.activeRun = runs.find((r) => r.status !== "completed") || null;
    state.activeStep = null;
    if (state.activeRun) {
      // Qual passo do workflow está rodando agora (instalando, processando...)
      try {
        const jobs = await gh(`/actions/runs/${state.activeRun.id}/jobs`);
        const steps = jobs.jobs?.[0]?.steps || [];
        const cur = steps.find((st) => st.status === "in_progress") || steps.find((st) => st.status === "queued");
        if (cur) state.activeStep = STEP_LABELS[cur.name] || cur.name;
      } catch (_) { /* sem detalhes */ }
    }
    // Terminou a execução que estava rodando: o botão mostra "Concluído" por alguns segundos
    if (state.hadRun && !state.activeRun) state.runFinished = Date.now();
    if (state.activeRun) state.runStarting = 0;
    state.hadRun = !!state.activeRun;
  } catch (e) { /* sem execuções: a faixa de situação só não mostra o andamento */ }
  renderRunBtn();
}

// ------------------------------------------------------------------ faixa "como está tudo agora"
/** O processamento automático roda de hora em hora no minuto 23 (UTC); o GitHub costuma atrasar alguns minutos. */
function nextCron() {
  const d = new Date();
  d.setUTCSeconds(0, 0);
  d.setUTCMinutes(23);
  if (d.getTime() <= Date.now()) d.setUTCHours(d.getUTCHours() + 1);
  return d;
}
const hhmm = (d) => new Date(d).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
function fmtClock(sec) {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
function fmtUntil(iso) {
  const min = Math.max(0, Math.round((new Date(iso) - Date.now()) / 60000));
  return min < 1 ? "em instantes" : `em ${min} min`;
}

/** O vídeo tem um problema (erro, repetido ou recusado), dispensado ou não. */
const hasProblem = (i) => i.status === "error" || (i.status === "draft" && !!dupOf(i)) || ["rejected", "blocked", "failed"].includes(i.review?.kind);
/** Assinatura do problema atual: dispensar guarda ela, e um problema novo (outra assinatura) volta a avisar. */
function problemSig(i) {
  if (!hasProblem(i)) return "";
  if (i.status === "error") return `e:${i.failed_status || ""}:${String(i.error || "").slice(0, 200)}`;
  if (i.status === "draft" && dupOf(i)) return `d:${i.dup_bvid}`;
  return `r:${i.review.kind}:${String(i.review.reason || "").slice(0, 200)}`;
}
const isDismissed = (i) => !!i.attn_dismissed && i.attn_dismissed === problemSig(i);
const needsAttention = (i) => hasProblem(i) && !isDismissed(i);

/** Dispensa o aviso de atenção (fica gravado na fila, vale em todos os aparelhos). */
function dismissAttention(ids, msg) {
  ids = [].concat(ids);
  later((q) => {
    for (const it of q.items) if (ids.includes(it.id) && hasProblem(it)) it.attn_dismissed = problemSig(it);
  }, `fila: dispensar aviso de ${ids.length === 1 ? ids[0] : `${ids.length} vídeos`}`, msg, { run: false });
}

const FAIL_SEEN_KEY = "vitrine.failDismissed";

function renderStrip() {
  const el = $("#strip");
  if (!state.lastRefresh && !state.offline) return;
  const all = state.queue.items;
  const r = state.activeRun;
  const lastDone = (state.runs || []).find((x) => x.status === "completed");
  const attn = all.filter(needsAttention).length;
  const n = state.counts || {};
  // Os números que antes eram quatro cartões; zero não aparece
  const nums = M.on() ? "" : [
    n.week && `<button type="button" class="link-btn" data-goto="done">${n.week} publicado${n.week === 1 ? "" : "s"} na semana</button>`,
    n.cuts && `<a href="shorts.html">${n.cuts} corte${n.cuts === 1 ? "" : "s"} pronto${n.cuts === 1 ? "" : "s"}</a>`].filter(Boolean).join('<span class="sep" aria-hidden="true">·</span>');
  let kind, html;
  if (r) {
    const since = r.run_started_at || r.created_at;
    kind = "run";
    html = `<span class="strip-dot" aria-hidden="true"></span><p><b>${r.status === "in_progress" ? "Executando agora" : "Esperando o GitHub começar"}</b>
      <span class="muted">${state.activeStep ? `${esc(state.activeStep)} · ` : ""}${r.status === "in_progress" ? `<span data-elapsed="${esc(since)}">${fmtClock((Date.now() - new Date(since)) / 1000)}</span>` : "costuma levar menos de 1 minuto"}</span></p>${nums ? `<span class="strip-nums">${nums}</span>` : ""}
      <a class="btn ghost small" href="${esc(r.html_url)}" target="_blank" rel="noopener">${icon("external")}Acompanhar</a>`;
  } else if (lastDone && lastDone.conclusion === "failure" && String(lastDone.id) !== localStorage.getItem(FAIL_SEEN_KEY)) {
    kind = "fail";
    html = `<span class="strip-ic">${icon("alert")}</span><p><b>A última execução falhou</b> <span class="muted">${timeHtml(lastDone.updated_at, fmtAgo(lastDone.updated_at))}</span></p>
      <a class="btn ghost small" href="${esc(lastDone.html_url)}" target="_blank" rel="noopener">${icon("external")}Ver o erro</a>
      <button type="button" class="ghost small" data-strip="fail-ok" data-run="${esc(String(lastDone.id))}">${icon("x")}Dispensar</button>`;
  } else if (attn) {
    kind = "warn";
    html = `<span class="strip-ic">${icon("alert")}</span><p><b>${attn === 1 ? "1 vídeo precisa" : `${attn} vídeos precisam`} de atenção</b> <span class="muted">erro no envio, repetido ou recusado na análise</span></p>
      <div class="row wrap"><button type="button" class="ghost small" data-strip="attn">Ver</button>
      <button type="button" class="ghost small" data-strip="attn-ok">${icon("x")}${attn === 1 ? "Dispensar aviso" : "Dispensar todos"}</button></div>`;
  } else {
    kind = "ok";
    const next = nextCron();
    const pubs = all.filter((i) => i.publish_at && new Date(i.publish_at).getTime() > Date.now() && ["ready", "done"].includes(i.status))
      .map((i) => i.publish_at).sort();
    html = `<span class="strip-ic">${icon("check")}</span><p><b>Tudo em dia.</b>
      <span class="muted" title="Próxima execução automática por volta das ${hhmm(next)}">Próxima execução <span data-until="${next.toISOString()}">${fmtUntil(next)}</span>${pubs.length ? `, próxima publicação ${esc(fmtAhead(pubs[0]))}` : ""}.</span></p>
      ${nums ? `<span class="strip-nums">${nums}</span>` : ""}`;
  }
  el.className = `strip s-${kind}`;
  el.innerHTML = html;
  if (M.on()) phoneStatus(kind, r, attn);
}

// ------------------------------------------------------------------ selo "ao vivo / atualizado há"
function renderFresh() {
  const b = $("#btn-refresh");
  if (!b) return;
  const live = isBusy();
  const ago = state.lastRefresh ? Math.round((Date.now() - state.lastRefresh) / 1000) : null;
  const agoTxt = ago === null ? "" : ago < 5 ? "agora" : ago < 60 ? `há ${ago} s` : `há ${Math.round(ago / 60)} min`;
  b.classList.toggle("is-live", live);
  $("#fresh-lbl").textContent = live ? "Ao vivo" : ago === null ? "Atualizar" : `Atualizado ${agoTxt}`;
  b.setAttribute("aria-label", (live ? "Ao vivo: atualiza a cada 8 segundos. " : "") +
    (ago === null ? "Atualizar" : `Atualizado ${agoTxt}. Clique para atualizar agora.`));
}

/** Uma vez por segundo: relógios da faixa, do botão e do selo. Só troca texto. */
function tick() {
  document.querySelectorAll("[data-elapsed]").forEach((el) => { el.textContent = fmtClock((Date.now() - new Date(el.dataset.elapsed)) / 1000); });
  document.querySelectorAll("[data-until]").forEach((el) => { el.textContent = fmtUntil(el.dataset.until); });
  renderFresh();
  if (state.runFinished && Date.now() - state.runFinished > 10000 && !state.activeRun) { state.runFinished = 0; renderRunBtn(); }
  if (state.runStarting && Date.now() - state.runStarting > 90000) { state.runStarting = 0; renderRunBtn(); }
}

// ------------------------------------------------------------------ "Processar agora" com estado
function renderRunBtn() {
  const b = $("#btn-run");
  const r = state.activeRun;
  let html, busy = false, title = "Dispara o processamento da fila agora";
  if (r) {
    busy = true;
    const since = r.run_started_at || r.created_at;
    html = `<span class="spin-dot" aria-hidden="true"></span><span class="lbl">${r.status === "in_progress"
      ? `Executando · <span data-elapsed="${esc(since)}">${fmtClock((Date.now() - new Date(since)) / 1000)}</span>` : "Na fila do GitHub"}</span>`;
    title = "Uma execução está em andamento";
  } else if (state.runStarting) {
    busy = true;
    html = `<span class="spin-dot" aria-hidden="true"></span><span class="lbl">Iniciando…</span>`;
    title = "Pedindo ao GitHub para começar";
  } else if (state.runFinished) {
    html = `${icon("check")}<span class="lbl">Concluído</span>`;
  } else {
    html = `${icon("play")}<span class="lbl">Processar agora</span>`;
  }
  if (b.dataset.html !== html) { b.innerHTML = html; b.dataset.html = html; }
  b.setAttribute("aria-disabled", String(busy));
  b.classList.toggle("running", busy);
  b.title = title;
  b.setAttribute("aria-label", busy ? title : "Processar agora");
}

function openRunPop() {
  const btn = $("#btn-run"), pop = $("#run-pop");
  if (btn.getAttribute("aria-disabled") === "true") { toast(btn.title); return; }
  const all = state.queue.items;
  const ready = all.filter((i) => i.status === "ready" && !(i.publish_at && new Date(i.publish_at) - Date.now() > 15 * DAY)).length;
  const fetching = all.filter((i) => i.status === "new").length;
  const bits = [];
  if (ready) bits.push(`${ready === 1 ? "1 vídeo aprovado" : `${ready} vídeos aprovados`} para enviar`);
  if (fetching) bits.push(`${fetching === 1 ? "1 vídeo" : `${fetching} vídeos`} buscando dados do YouTube`);
  pop.innerHTML = `<p id="run-pop-t" class="run-pop-t">${bits.length ? "Processar agora?" : "Não há nada aprovado esperando"}</p>
    <p class="muted small">${bits.length ? `Vai cuidar de ${esc(bits.join(" e "))}.` : "A execução ainda confere a análise da Bilibili, as outras plataformas e as playlists."}
      Sem isso, a próxima execução automática é por volta das ${hhmm(nextCron())}.</p>
    <div class="row wrap"><button type="button" class="primary small" data-pop="go">${icon("play")}${bits.length ? "Processar agora" : "Rodar mesmo assim"}</button>
      <button type="button" class="ghost small" data-pop="no">Cancelar</button></div>`;
  const rect = btn.getBoundingClientRect();
  pop.style.top = `${Math.round(rect.bottom + 8)}px`;
  pop.style.right = `${Math.max(8, Math.round(innerWidth - rect.right))}px`;
  pop.classList.remove("hidden");
  btn.setAttribute("aria-expanded", "true");
  pop.querySelector("[data-pop=go]").focus();
}

function closeRunPop(focus = true) {
  if ($("#run-pop").classList.contains("hidden")) return;
  $("#run-pop").classList.add("hidden");
  $("#btn-run").setAttribute("aria-expanded", "false");
  if (focus) $("#btn-run").focus();
}

async function dispatchRun() {
  closeRunPop();
  state.runStarting = Date.now();
  renderRunBtn();
  try {
    await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
    toast("Processamento disparado. Começa em alguns segundos.");
    setTimeout(loadRuns, 4000);
  } catch (e) {
    state.runStarting = 0;
    renderRunBtn();
    toast(e.message, true);
  }
}

// ------------------------------------------------------------------ desfazer: a ação vale na hora e só é gravada depois
const UNDO_MS = 6000;
let commitChain = Promise.resolve();

/** Aplica `fn` na tela agora e grava no GitHub depois de UNDO_MS, se ninguém clicar em Desfazer.
 * `run: false` = não liga o servidor. `batch` junta cliques seguidos (ex.: vários em Espera) numa gravação só. */
function later(fn, message, msg, { run = true, batch = "" } = {}) {
  const p = { fn, message, run, batch };
  state.pending.push(p);
  state.queue = withPending(state.raw);
  render();
  const group = () => (batch ? state.pending.filter((x) => x.batch === batch) : [p]);
  group().forEach((x) => clearTimeout(x.timer));
  p.timer = setTimeout(() => commitPending(group()), UNDO_MS);
  toast(msg, {
    ms: UNDO_MS,
    action: {
      label: "Desfazer",
      fn: () => {
        if (!state.pending.includes(p)) { toast("Já foi salvo; não dá mais para desfazer.", true); return; }
        clearTimeout(p.timer);
        state.pending = state.pending.filter((x) => x !== p);
        const rest = batch ? group() : []; // o relógio do grupo estava no último clique
        if (rest.length) rest.at(-1).timer = setTimeout(() => commitPending(group()), UNDO_MS);
        state.queue = withPending(state.raw);
        render();
        toast("Desfeito.");
      },
    },
  });
}

function commitPending(list) {
  list = list.filter((p) => state.pending.includes(p));
  if (!list.length) return commitChain;
  list.forEach((p) => clearTimeout(p.timer));
  state.pending = state.pending.filter((p) => !list.includes(p));
  state.saving.push(...list); // continua valendo na tela enquanto grava
  const done = () => { state.saving = state.saving.filter((p) => !list.includes(p)); };
  const errors = [];
  commitChain = commitChain
    .then(async () => { for (const p of list) if (p.prepare) { await p.prepare(); p.prepare = null; } }) // ex.: mandar a thumb antes
    .then(() => mutateQueue((q) => {
      errors.length = 0;
      for (const p of list) { try { p.fn(q); } catch (e) { errors.push(e.message); } }
    }, list.length > 4 ? `${list[0].message} + ${list.length - 1} mudanças` : list.map((p) => p.message).join(" + "),
    { run: list.some((p) => p.run), onSaved: done }))
    .then(() => { if (errors.length) toast(errors[0], true); })
    .catch((e) => {
      done();
      state.queue = withPending(state.raw);
      render();
      // Nada se perde: o que não gravou pode ser mandado de novo com um toque
      toast(`Não consegui salvar${list[0].name ? ` "${list[0].name}"` : ""}, e voltou como estava. ${friendlyError(e.message).hint}`, { error: true, ms: 20000,
        action: { label: "Tentar de novo", fn: () => { state.pending.push(...list); state.queue = withPending(state.raw); render(); commitPending(list); } } });
    });
  return commitChain;
}

/** Vale na tela agora e já vai sendo gravada por trás, sem esperar e sem "Desfazer" (aprovar, subir). */
function saveNow(fn, message, { run = true, name = "", prepare = null } = {}) {
  const p = { fn, message, run, name, prepare };
  state.pending.push(p);
  state.queue = withPending(state.raw);
  render();
  return commitPending([...state.pending]); // o que esperava "Desfazer" vai junto, na ordem
}

const flushPending = () => commitPending([...state.pending]);

/** Muda o status de um vídeo com "Desfazer". */
function setStatusLater(ids, status, extra, msg) {
  ids = [].concat(ids);
  later((q) => {
    for (const it of q.items) {
      if (ids.includes(it.id) && it.status !== "uploading") Object.assign(it, { status, error: null, step: null, updated_at: new Date().toISOString() }, extra);
    }
  }, `fila: ${ids.length === 1 ? ids[0] : `${ids.length} vídeos`} -> ${status}`, msg, { run: ["ready", "new"].includes(status) });
}

/** Tira vídeos da fila com "Desfazer" (nunca o que está subindo agora). */
function removeLater(ids, msg) {
  later((q) => {
    const busy = q.items.find((x) => ids.includes(x.id) && x.status === "uploading");
    q.items = q.items.filter((x) => !ids.includes(x.id) || x.status === "uploading");
    if (busy && ids.length === 1) throw new Error("Esse vídeo está sendo enviado agora; espere terminar para excluir.");
  }, `fila: excluir ${ids.length === 1 ? ids[0] : `${ids.length} vídeos`}`, msg, { run: false });
}

// ------------------------------------------------------------------ seleção e ações em lote
function syncPicks() {
  for (const id of [...state.selected]) if (!state.queue.items.some((i) => i.id === id)) state.selected.delete(id);
  document.querySelectorAll("#queue .item").forEach((el) => {
    const on = state.selected.has(el.dataset.id);
    el.classList.toggle("sel", on);
    const cb = el.querySelector("input[data-pick]");
    if (cb) cb.checked = on;
  });
  document.body.classList.toggle("picking", state.selected.size > 0);
  renderBulk();
}

function visibleIds() {
  return [...document.querySelectorAll("#queue .item")].map((el) => el.dataset.id);
}

function renderBulk() {
  const bar = $("#bulk");
  const sel = state.queue.items.filter((i) => state.selected.has(i.id));
  document.body.classList.toggle("has-bulk", sel.length > 0);
  if (!sel.length) { bar.classList.add("hidden"); bar.innerHTML = ""; return; }
  const n = (f) => sel.filter(f).length;
  const drafts = n((i) => i.status === "draft" && !dupOf(i));
  const ready = n((i) => i.status === "ready");
  const del = n((i) => i.status !== "uploading");
  const attnN = n(needsAttention);
  if (M.on()) { phoneBulk(bar, sel); return; }
  const vis = visibleIds().length;
  const html = `<p class="bulk-n"><b>${sel.length === 1 ? "1 selecionado" : `${sel.length} selecionados`}</b>
      ${sel.length < vis ? `<button type="button" class="link-btn small" data-bulk="all">Selecionar os ${vis}</button>` : ""}</p>
    <div class="bulk-btns">
      ${drafts ? `<button type="button" class="primary bili small" data-bulk="approve">${icon("up")}Upar${drafts > 1 ? ` (${drafts})` : ""}</button>` : ""}
      ${ready ? `<button type="button" class="ghost small" data-bulk="unapprove">Voltar a rascunho${ready > 1 ? ` (${ready})` : ""}</button>` : ""}
      ${attnN ? `<button type="button" class="ghost small" data-bulk="dismiss">${icon("x")}Dispensar aviso${attnN > 1 ? ` (${attnN})` : ""}</button>` : ""}
      ${del ? `<button type="button" class="ghost small danger" data-bulk="delete">${icon("trash")}Remover${del > 1 ? ` (${del})` : ""}</button>` : ""}
      <button type="button" class="ghost icon-only small" data-bulk="clear" aria-label="Limpar seleção" title="Limpar seleção (Esc)">${icon("x")}</button>
    </div>`;
  if (bar.dataset.html !== html) { bar.innerHTML = html; bar.dataset.html = html; }
  bar.classList.remove("hidden");
}

function bulkAction(act) {
  const sel = state.queue.items.filter((i) => state.selected.has(i.id));
  const ids = (f) => sel.filter(f).map((i) => i.id);
  const plural = (k, one, many) => (k === 1 ? one : many.replace("#", k));
  switch (act) {
    case "all": visibleIds().forEach((id) => state.selected.add(id)); syncPicks(); return;
    case "clear": state.selected.clear(); syncPicks(); return;
    case "more": phoneBulkMore(sel); return;
    case "review": openEditorList(ids((i) => i.status !== "uploading")); return;
    case "approve": {
      const ok = ids((i) => i.status === "draft" && !dupOf(i) && i.title);
      const noTitle = sel.filter((i) => i.status === "draft" && !dupOf(i) && !i.title).length;
      if (!ok.length) { toast("Preencha o título antes de upar: nenhum dos selecionados tem título.", true); return; }
      setStatusLater(ok, "ready", {}, plural(ok.length, "1 vídeo aprovado.", "# vídeos aprovados.") + " Sobem para a Bilibili em instantes." +
        (noTitle ? ` ${plural(noTitle, "1 ficou de fora por não ter título.", "# ficaram de fora por não terem título.")}` : ""));
      break;
    }
    case "unapprove": {
      const r = ids((i) => i.status === "ready");
      setStatusLater(r, "draft", {}, plural(r.length, "1 vídeo voltou para rascunho.", "# vídeos voltaram para rascunho."));
      break;
    }
    case "dismiss": {
      const d = ids(needsAttention);
      dismissAttention(d, plural(d.length, "1 aviso dispensado.", "# avisos dispensados."));
      break;
    }
    case "delete": {
      const d = ids((i) => i.status !== "uploading");
      const sent = sel.filter((i) => i.status === "done").length;
      const q = plural(d.length, "Remover 1 vídeo da lista?", "Remover # vídeos da lista?") +
        (sent ? `\n\n${plural(sent, "1 já foi enviado e continua", "# já foram enviados e continuam")} na Bilibili: só ${sent === 1 ? "sai" : "saem"} da lista do site.` : "") +
        (d.length > sent ? `\n\n${plural(d.length - sent, "1 ainda não enviado sai da fila e não vai", "# ainda não enviados saem da fila e não vão")} subir.` : "");
      if (!confirm(q)) return;
      removeLater(d, plural(d.length, "1 vídeo removido da lista.", "# vídeos removidos da lista.") + (sent ? " Na Bilibili nada mudou." : ""));
      break;
    }
  }
  state.selected.clear();
  syncPicks();
}

// Nomes amigáveis dos passos do workflow
const STEP_LABELS = {
  "Set up job": "ligando o servidor do GitHub",
  "Verificar se há algo a fazer": "verificando a fila",
  "Run actions/checkout@v5": "preparando o servidor",
  "Run actions/setup-python@v6": "instalando ferramentas",
  "Run denoland/setup-deno@v2": "instalando ferramentas",
  "Buscar ffmpeg guardado": "preparando o servidor",
  "Preparar ffmpeg": "preparando o servidor",
  "Instalar dependências": "instalando ferramentas",
  "Processar": "processando",
};

/** Algo em andamento? Então atualiza a cada poucos segundos. */
function isBusy() {
  const recent = (i) => Date.now() - new Date(i.updated_at || i.created_at || 0).getTime() < 3 * 60 * 1000;
  return !!state.activeRun || !!state.runStarting || state.queue.items.some((i) => (["new", "uploading"].includes(i.status) && !i.next_try_at) || busyTarget(i) ||
    // acabou de ser aprovado: a execução deve aparecer em instantes
    (i.status === "ready" && !i.publish_at && !i.next_try_at && recent(i)));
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
  active: (i) => i.status !== "done" && i.status !== "waiting",
  waiting: (i) => i.status === "waiting",
  done: (i) => i.status === "done",
  all: () => true,
};

function emptyHtml() {
  const art = `<svg viewBox="0 0 84 62" aria-hidden="true"><rect x="4" y="8" width="76" height="48" rx="11" fill="#8b5cf6" opacity=".18"/>
    <rect x="14" y="15" width="56" height="34" rx="7" fill="var(--card)" stroke="#8b5cf6" stroke-width="2"/>
    <path d="M36 25l12 7-12 7z" fill="#fb7299"/></svg>`;
  const total = state.queue.items.length;
  const waiting = state.queue.items.filter(FILTERS.waiting).length;
  const msg = state.filter === "done"
    ? ["Nenhum vídeo enviado ainda", "Os vídeos aparecem aqui depois de publicados na Bilibili."]
    : state.filter === "waiting"
      ? ["A lista de espera está vazia", "Cole um link, uma playlist ou um canal. Os vídeos esperam aqui até você clicar em Subir."]
      : total && state.filter === "active" && waiting
        ? ["Nada andando agora", `${waiting === 1 ? "1 vídeo está" : `${waiting} vídeos estão`} na lista de espera, esperando você clicar em Subir.`]
        : total && state.filter === "active"
          ? ["Nada pendente", "Tudo o que estava na fila já foi enviado. Cole um link para mandar mais."]
          : ["A fila está vazia", "Cole um link do YouTube para começar."];
  const btn = state.filter === "active" && waiting
    ? `<button class="primary small" data-wact="goto-wait">${icon("clock")}Ver a lista de espera</button>`
    : state.filter !== "done" ? `<button class="primary small" data-act="focus-add">${icon("plus")}Colar um link</button>` : "";
  return `<div class="card empty">${art}<b>${msg[0]}</b><p class="muted">${msg[1]}</p>${btn}</div>`;
}

function whenHtml(i) {
  if (i.status === "done" && i.uploaded_at) return `<span>${icon("check")} Enviado ${timeHtml(i.uploaded_at, fmtAgo(i.uploaded_at))}</span>`;
  if (i.publish_at && i.status !== "waiting") {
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

/** De onde o vídeo vem e para onde vai, com a cor de cada plataforma. */
function platformsHtml(i) {
  const extra = Object.keys(PLATFORMS).filter((p) => i?.targets?.[p]).map((p) => `<span class="plat pf-${p}">${esc(PLATFORMS[p])}</span>`).join("");
  return `<p class="platforms"><span class="plat yt">${icon("yt")}YouTube</span><span class="plat-arrow" aria-label="para">→</span><span class="plat bili">bilibili</span>${extra}</p>`;
}

/** Anel de progresso desenhado sobre a thumb do vídeo que está subindo. */
function thumbRingHtml(item) {
  const p = state.progress;
  if (item.status !== "uploading") return "";
  const pct = p && p.id === item.id && typeof p.percent === "number" ? Math.max(0, Math.min(100, p.percent)) : null;
  const C = 2 * Math.PI * 26;
  const ring = pct === null
    ? `<circle cx="32" cy="32" r="26" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="5"/>
       <circle class="spin" cx="32" cy="32" r="26" fill="none" stroke="#fb7299" stroke-width="5" stroke-linecap="round" stroke-dasharray="${(C * 0.28).toFixed(1)} ${C.toFixed(1)}"/>`
    : `<circle cx="32" cy="32" r="26" fill="none" stroke="rgba(255,255,255,.25)" stroke-width="5"/>
       <circle cx="32" cy="32" r="26" fill="none" stroke="${p.phase === "upload" ? "#fb7299" : "#00aeec"}" stroke-width="5" stroke-linecap="round"
         stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${(C * (1 - pct / 100)).toFixed(1)}" transform="rotate(-90 32 32)"/>`;
  return `<div class="thumb-ring" role="img" aria-label="${pct === null ? "Processando" : `${Math.round(pct)}% concluído`}">
    <svg viewBox="0 0 64 64" aria-hidden="true">${ring}</svg><span>${pct === null ? "" : `${Math.round(pct)}%`}</span></div>`;
}

// Análise (审核) da Bilibili: o que a Vitrine viu no Creator Center depois do envio
const REVIEW_KIND = {
  review: ["Em análise na Bilibili", "info", "clock"],
  live: ["No ar na Bilibili", "done", "check"],
  scheduled: ["Aprovado na análise", "ready", "check"],
  rejected: ["Recusado na análise", "error", "alert"],
  blocked: ["Bloqueado na Bilibili", "error", "alert"],
  failed: ["Falha no processamento da Bilibili", "error", "alert"],
  removed: ["Removido da Bilibili", "info", "trash"],
  unknown: ["Não encontrado na Bilibili", "info", "search"],
};
// Palavras comuns nos motivos de recusa -> explicação em português
const REVIEW_HINTS = [
  [/封面/, "a capa (thumb)"], [/标题/, "o título"], [/简介/, "a descrição"], [/标签|tag/i, "as tags"],
  [/分区/, "a categoria (分区) escolhida"], [/引流|站外|二维码|联系方式|外链/, "links, @ ou QR code de outras plataformas"],
  [/版权|转载|搬运|来源|授权|自制/, "direitos autorais: confira se é original (自制) ou repost (转载) com a fonte"],
  [/画质|低质|清晰度/, "a qualidade do vídeo"], [/重复/, "vídeo repetido"], [/敏感|违规|不适宜|政治|暴力|血腥/, "conteúdo sensível"],
  [/音频|声音|无声/, "o áudio"], [/广告|商业|推广/, "propaganda"],
];

/** Motivos inteiros que a Bilibili costuma mandar, já em português. */
const REVIEW_PT = [[/稿件中发现问题/, "Problema encontrado no vídeo"], [/审核不通过|未通过/, "Não passou na análise"], [/重复投稿/, "Vídeo repetido"], [/侵权|版权/, "Problema de direitos autorais"]];
function reviewWhy(r) {
  if (!r?.reason) return "";
  const pt = REVIEW_PT.find(([re]) => re.test(r.reason))?.[1];
  const hints = [...new Set(REVIEW_HINTS.filter(([re]) => re.test(r.reason)).map(([, h]) => h))];
  return pt ? `${pt}${hints.length ? `: ${hints.join(", ")}` : ""}` : hints.length ? `Problema com ${hints.join(", ")}` : `Motivo em chinês: ${r.reason}`;
}

function reviewHtml(i) {
  const r = i.review;
  if (i.status !== "done" || !r?.kind) return "";
  const [label, cls, ic] = REVIEW_KIND[r.kind] || [r.label || r.kind, "info", "dot"];
  const extra = [];
  if (r.kind === "scheduled") extra.push(i.publish_at ? `publica ${esc(fmtAhead(i.publish_at))}` : "publicação agendada");
  if (r.checked_at) extra.push(`conferido ${timeHtml(r.checked_at, fmtAgo(r.checked_at))}`);
  const bad = ["rejected", "blocked", "failed"].includes(r.kind);
  let box = "";
  if (bad || (r.reason && r.kind !== "live")) {
    const hints = [...new Set(REVIEW_HINTS.filter(([re]) => re.test(r.reason || "")).map(([, h]) => h))];
    const tr = r.reason ? `https://translate.google.com/?sl=zh-CN&tl=pt&op=translate&text=${encodeURIComponent(r.reason)}` : "";
    box = `<div class="err-box review-box">
        <p class="err-title">${icon("alert")}${esc(label)}${hints.length ? `: problema com ${esc(hints.join(", "))}` : ""}</p>
        ${r.reason ? `<p class="err-hint"><b>Motivo da Bilibili:</b> ${REVIEW_PT.some(([re]) => re.test(r.reason)) ? `${esc(reviewWhy(r))} ` : ""}<span lang="zh"${REVIEW_PT.some(([re]) => re.test(r.reason)) ? ' class="muted"' : ""}>${esc(r.reason)}</span> <a href="${tr}" target="_blank" rel="noopener">Traduzir</a></p>` : ""}
        <p class="err-hint">Corrija no painel da Bilibili (编辑) e reenvie por lá, ou ajuste aqui e use Enviar de novo.</p>
        <div class="row wrap" style="margin-top:8px">
          <a class="btn ghost small" href="https://member.bilibili.com/platform/upload-manager/article" target="_blank" rel="noopener">${icon("external")}Abrir no painel da Bilibili</a>
          <button class="ghost small" data-act="recheck-review">${icon("refresh")}Verificar de novo</button>
        </div>
      </div>`;
  }
  const again = !bad && ["review", "unknown", "removed"].includes(r.kind) && !r.recheck
    ? ` <button class="link-btn small" data-act="recheck-review">Verificar agora</button>` : "";
  const wait = r.recheck ? ` <span class="muted small">verificando…</span>` : "";
  return `<div class="review" aria-label="Análise da Bilibili">${badgeHtml(label, cls, ic)}
      ${extra.length ? `<span class="muted small">${extra.join(" · ")}</span>` : ""}${again}${wait}</div>${box}`;
}

// ------------------------------------------------------------------ status de envio em destaque
// Vídeo que vai subir sozinho: caixa roxa, selo, etapas, cronômetro, aviso na capa,
// bloco "Próximo a subir", barra fixa embaixo e aviso na aba.
const AUTO_STEPS = ["Envio automático", "GitHub iniciar", "Dados do vídeo", "Enviar à Bilibili"];
const SLOW_WAIT = 3 * 60 * 1000; // passou disso esperando o GitHub: avisa que está demorando

/** Em que fase está o vídeo que vai subir sozinho (null se não vai subir agora). */
function autoInfo(i) {
  const r = state.activeRun;
  const live = r || state.runStarting;
  const ok = (i.status === "new" && i.auto_approve) || (i.status === "ready" && !i.next_try_at && live);
  if (!ok || i.next_try_at) return null;
  const isNew = i.status === "new";
  let phase, since, title, detail, badge, cover;
  if (r && r.status === "in_progress") {
    phase = "run"; since = r.run_started_at || r.created_at;
    title = isNew ? "Buscando os dados do vídeo" : "Execução em andamento: o envio começa em instantes";
    detail = state.activeStep || "execução em andamento";
    badge = "Executando agora"; cover = isNew ? "Buscando dados" : "Começando o envio";
  } else if (live) {
    phase = "queued"; since = r ? r.created_at : new Date(state.runStarting).toISOString();
    title = r ? "Esperando o GitHub iniciar a execução" : "Pedindo ao GitHub para começar";
    detail = "costuma levar menos de 1 minuto";
    badge = "Na fila do GitHub"; cover = "Sobe em instantes";
  } else {
    phase = "idle"; since = i.updated_at > i.created_at ? i.updated_at : i.created_at; // desde a aprovação, não desde que entrou na espera
    title = "Vai subir para a Bilibili assim que os dados chegarem";
    detail = `próxima execução por volta das ${hhmm(nextCron())}`;
    badge = "Vai subir sozinho"; cover = "Sobe na próxima execução";
  }
  const slow = phase === "queued" && since && Date.now() - new Date(since).getTime() > SLOW_WAIT;
  // Etapas: 0 sempre feita; 1 = GitHub; 2 = dados (já feita se aprovado); 3 = envio
  const st = ["ok",
    phase === "run" ? "ok" : "now",
    !isNew ? "ok" : phase === "run" ? "now" : "",
    !isNew && phase === "run" ? "now" : ""];
  return { phase, since, title, detail, badge, cover, slow, st, run: r };
}

function autoBoxHtml(a) {
  const steps = `<ol class="steps up-steps" aria-label="Etapas do envio automático">${AUTO_STEPS.map((s, k) =>
    `<li class="${a.st[k]}"${a.st[k] === "now" ? ' aria-current="step"' : ""}><i></i><span>${s}<span class="sr-only">${a.st[k] === "ok" ? " (feito)" : a.st[k] === "now" ? " (agora)" : ""}</span></span></li>`).join("")}</ol>`;
  const clock = a.since ? `<span class="up-clock" title="${a.phase === "run" ? "Executando há" : "Esperando há"}"><span data-elapsed="${esc(a.since)}">${fmtClock((Date.now() - new Date(a.since)) / 1000)}</span><small>${a.phase === "run" ? "executando" : "esperando"}</small></span>` : "";
  const slow = a.slow ? `<p class="up-slow">${icon("alert")}Está demorando mais que o normal.${a.run ? ` <a href="${esc(a.run.html_url)}" target="_blank" rel="noopener">Ver no GitHub</a>` : ""}</p>` : "";
  return `<div class="up-box ph-${a.phase}${a.slow ? " slow" : ""}">
      <div class="up-head"><span class="up-ico" aria-hidden="true"><span class="up-spin"></span></span>
        <div class="up-txt"><b>${esc(a.title)}</b>
          <span class="up-chips"><span class="up-chip ok">${icon("check")}Envio automático</span><span class="up-chip wait">${icon("clock")}${esc(a.detail)}</span></span></div>
        ${clock}</div>
      <div class="up-bar" aria-hidden="true"><div class="progress-fill indeterminate"></div></div>
      ${steps}${slow}
    </div>`;
}

// ------------------------------------------------------------------ a que horas fica pronto
/** Segundos de download e de envio de um vídeo, pelos últimos envios (ou pela média do canal, se ainda não há medidas). */
function sendTimes() {
  const med = (l) => l.sort((a, b) => a - b)[l.length >> 1];
  const done = state.queue.items.filter((i) => i.took?.upload && i.yt?.duration).slice(-20);
  const rate = (k, base, per) => {
    const l = done.filter((i) => i.took[k]).map((i) => Math.max(0, i.took[k] - base) / i.yt.duration);
    return l.length >= 4 ? med(l) : per;
  };
  const dl = rate("download", 25, 0.045), up = rate("upload", 20, 0.022);
  return (i) => { const d = itemDur(i) || 1500; return { dl: 25 + dl * d, up: 20 + up * d }; };
}

let fcKey = "", fcMap = new Map();
/** Map id -> { at: Date, pos } de tudo que vai subir, na ordem do servidor (um envio por vez, o próximo já baixando). */
function forecast() {
  const key = `${Math.floor(Date.now() / 15000)}|${state.progress?.updated_at}|${state.activeRun?.id}|` + state.queue.items.map((i) => (["ready", "new", "uploading"].includes(i.status) ? i.id + i.status + i.auto_approve + i.next_try_at : "")).join("");
  if (key === fcKey) return fcMap;
  fcKey = key;
  fcMap = new Map();
  const now = Date.now(), t = sendTimes();
  const wait = (i) => i.next_try_at || (i.publish_at && new Date(i.publish_at).getTime() - now > 14.9 * DAY);
  const all = state.queue.items;
  const up = all.find((i) => i.status === "uploading");
  const next = [...all.filter((i) => i.status === "ready" && !wait(i)), ...all.filter((i) => i.status === "new" && i.auto_approve && !i.next_try_at)];
  // Servidor parado: cerca de 1 minuto e meio para ligar e se preparar
  let free = now + (up || (state.activeRun?.status === "in_progress") ? 20000 : 90000); // quando o envio anterior termina
  let canLoad = free; // quando o download deste pode começar
  let pos = 0;
  if (up) {
    const p = state.progress?.id === up.id ? state.progress : null, x = t(up);
    const age = (now - new Date(up.updated_at || now).getTime()) / 1000;
    const toUp = p?.phase === "upload" || /enviando/.test(up.step || "") ? 0 : Math.max(5, p?.eta != null ? p.eta + 10 : x.dl - age);
    const left = toUp ? x.up : Math.max(5, p?.phase === "upload" && p.eta != null ? p.eta + 10 : x.up - age);
    canLoad = now + toUp * 1000;
    free = canLoad + left * 1000;
    fcMap.set(up.id, { at: new Date(free), pos: ++pos });
  }
  for (const i of next) {
    const x = t(i);
    const start = Math.max(free, canLoad + x.dl * 1000);
    canLoad = start;
    free = start + x.up * 1000;
    fcMap.set(i.id, { at: new Date(free), pos: ++pos });
  }
  return fcMap;
}

/** "Pronto por volta das 17:42 · 2º da fila" ("" se não dá para prever). */
function etaHtml(i) {
  const f = forecast().get(i.id);
  if (!f || (i.publish_at && i.status !== "uploading")) return "";
  const day = f.at.toDateString() === new Date().toDateString() ? "" : "amanhã, ";
  return `<span class="eta" title="Estimativa pela duração do vídeo e pelos últimos envios">${icon("clock")} Pronto por volta das ${day}${hhmm(f.at)}${f.pos > 1 ? ` · ${f.pos}º da fila` : ""}</span>`;
}

/** O próximo da fila já está sendo baixado enquanto outro sobe. */
function aheadHtml(i) {
  const n = state.progress?.next;
  if (n?.id !== i.id || i.status !== "ready") return "";
  return n.percent >= 100 ? "Vídeo já baixado, esperando a vez de subir" : `Já baixando enquanto o outro sobe${typeof n.percent === "number" ? ` (${Math.round(n.percent)}%)` : ""}`;
}

/** Barra fixa no rodapé da tela enquanto há vídeo subindo ou prestes a subir. */
function renderDock() {
  const el = $("#updock");
  if (!el) return;
  const all = [...state.queue.items].reverse();
  const up = all.filter((i) => i.status === "uploading");
  const auto = all.filter((i) => autoInfo(i));
  const list = [...up, ...auto];
  document.body.classList.toggle("has-dock", list.length > 0);
  if (!list.length) { el.classList.add("hidden"); el.innerHTML = ""; el.dataset.html = ""; return; }
  const i = list[0];
  const name = i.title || i.yt?.title || "Buscando dados do vídeo…";
  let line;
  if (i.status === "uploading") {
    const p = state.progress?.id === i.id ? state.progress : null;
    const pct = typeof p?.percent === "number" ? ` · ${Math.round(p.percent)}%` : "";
    line = `${esc(p?.label || i.step || "Enviando")}${pct}${forecast().get(i.id) ? ` · pronto por volta das ${hhmm(forecast().get(i.id).at)}` : ""}`;
  } else {
    const a = autoInfo(i);
    line = `${esc(a.badge)}${a.since ? ` · <span data-elapsed="${esc(a.since)}">${fmtClock((Date.now() - new Date(a.since)) / 1000)}</span>` : ""}`;
  }
  const r = state.activeRun;
  const more = list.length > 1 ? `<span class="dock-more">+${list.length - 1}</span>` : "";
  const html = `<span class="up-spin" aria-hidden="true"></span>
    <button type="button" class="dock-main" data-dock="${esc(i.id)}" title="Mostrar na fila"><b>${esc(name)}</b><span>${line}</span></button>${more}
    ${r ? `<a class="btn small dock-btn" href="${esc(r.html_url)}" target="_blank" rel="noopener" aria-label="Acompanhar no GitHub">${icon("external")}<span class="dock-lbl">Acompanhar</span></a>` : ""}`;
  el.classList.remove("hidden");
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
}

// Grupos da lista, na ordem em que aparecem
const GROUPS = [
  ["busy", "Enviando agora", (i) => i.status === "uploading"],
  ["error", "Precisam de atenção", needsAttention],
  ["waiting", "Lista de espera", (i) => i.status === "waiting"],
  ["sched", "Agendados", (i) => i.status === "ready" && i.publish_at],
  ["ready", "Prontos para enviar", (i) => i.status === "ready" || (i.status === "new" && i.auto_approve)],
  ["draft", "Rascunhos", (i) => i.status === "draft" || i.status === "new"],
  ["done", "Publicados", (i) => i.status === "done"],
  ["muted", "Com erro (aviso dispensado)", (i) => i.status === "error"],
];

function itemHtml(i) {
  if (M.on()) return phoneItemHtml(i);
  const [label, cls, ic] = STATUS[i.status] || [i.status, "draft", "dot"];
  const thumb = i.cover && !["youtube", "none"].includes(i.cover) ? repoFileUrl(i.cover) : ytThumb(i);
  const vid = youtubeId(i.url);
  const title = i.title || i.yt?.title || (i.status === "new" ? "Buscando dados do vídeo…" : i.url);
  const needsTitle = !i.title && !i.yt?.title && i.status === "waiting" && vid;
  const meta = [];
  if (i.yt?.channel) meta.push(esc(i.yt.channel));
  else if (!i.title && !i.yt?.title) meta.push(esc(i.url.replace(/^https?:\/\/(www\.)?/, "")));
  const when = whenHtml(i);
  if (when) meta.push(when);
  const eta = etaHtml(i);
  if (eta) meta.push(eta);
  const hasProgress = (i.status === "uploading" || busyTarget(i)) && state.progress?.id === i.id;
  const notes = [];
  if (i.step && !hasProgress && i.status !== "error") notes.push(esc(i.step));
  // Runner no PC: a nova tentativa reaproveitou (ou continuou) o download da anterior
  if (i.resumed && hasProgress) {
    const gb = `${(i.resumed.bytes / 1e9).toFixed(1).replace(".", ",")} GB`;
    notes.push(i.resumed.kind === "reused" ? `↻ Download reaproveitado da tentativa anterior (${gb})` : `↻ Download continuado de onde parou (${gb} já estavam baixados)`);
  }
  if (["error", "ready"].includes(i.status) && i.cached_bytes) {
    notes.push(`${(i.cached_bytes / 1e9).toFixed(1).replace(".", ",")} GB já baixados ficaram guardados no seu PC: a próxima tentativa continua de onde parou.`);
  }
  if (aheadHtml(i)) notes.push(aheadHtml(i));
  const auto = autoInfo(i);
  const bv = onBili(i);
  if (i.status === "draft" && dupOf(i)) {
    notes.push(`⚠ Este vídeo já está na sua conta da Bilibili (${bvLink(i.dup_bvid)}); não vai subir sozinho`);
  } else if (bv) {
    notes.push(`⚠ Já está na sua conta da Bilibili: ${bv === "?" ? "BV desconhecido" : bvLink(bv)}`);
  }
  const twin = i.status === "draft" && i.dup_bvid ? twinHtml(i) : ""; // o servidor achou parecido: mostra os dois lado a lado
  if (i.status === "waiting") {
    const b = waitBadges(i);
    if (b) meta.push(b);
  }
  if (!auto && ["ready", "new"].includes(i.status) && !i.next_try_at && state.activeRun) {
    notes.push(state.activeRun.status === "in_progress"
      ? `⟳ Execução em andamento${state.activeStep ? ` (${esc(state.activeStep)})` : ""}; o envio começa em instantes`
      : "⏳ Esperando o GitHub iniciar a execução (costuma levar menos de 1 minuto)");
  }
  if (i.status === "done") {
    notes.push(i.bvid ? `<a href="https://www.bilibili.com/video/${esc(i.bvid)}" target="_blank" rel="noopener">Abrir ${esc(i.bvid)} na Bilibili</a>`
      : `<a href="https://member.bilibili.com/platform/upload-manager/article" target="_blank" rel="noopener">Ver no painel da Bilibili</a>`);
  }
  if (i.run_url && i.status === "uploading") notes.push(`<a href="${esc(i.run_url)}" target="_blank" rel="noopener">log</a>`);
  const dur = fmtDuration(i.yt?.duration);
  return `
    <article class="item${auto ? " auto" : ""}${state.selected.has(i.id) ? " sel" : ""}${state.editing?.id === i.id && $("#editor").open ? " editing" : ""}" data-id="${esc(i.id)}" aria-labelledby="t-${esc(i.id)}"${state.vtNames ? ` style="view-transition-name:v-${esc(String(i.id).replace(/[^\w-]/g, ""))}"` : ""}>
      <div class="thumb${thumb ? "" : " noimg"}">
        <label class="pick" title="Selecionar (Shift+clique marca um intervalo)"><input type="checkbox" data-pick${state.selected.has(i.id) ? " checked" : ""}><span class="sr-only">Selecionar ${esc(title)}</span></label>
        ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">` : ""}
        ${dur && i.status !== "uploading" ? `<span class="dur"><span class="sr-only">Duração </span>${dur}</span>` : ""}
        ${thumbRingHtml(i)}
        ${auto ? `<span class="up-cover"><span class="up-spin" aria-hidden="true"></span>${esc(auto.cover)}</span>` : ""}
      </div>
      <div class="body">
        ${platformsHtml(i)}
        <h3 id="t-${esc(i.id)}" class="clamp" title="${esc(title)}"${needsTitle ? ` data-oembed="${esc(vid)}"` : ""}>${i.kind === "short" ? `<span class="wbadge kind-short" title="${i.origin === "editor" ? "Vídeo vertical montado no Editor" : "Short do YouTube (vídeo vertical)"}">Short</span> ` : ""}${i.origin === "editor" ? `<span class="wbadge kind-editor" title="Montado no Editor de vídeos">Editor</span> ` : ""}${esc(title)}</h3>
        ${meta.length ? `<p class="meta">${meta.join('<span class="sep" aria-hidden="true"></span>')}</p>` : ""}
        ${auto ? autoBoxHtml(auto) : stepsHtml(i)}
        ${notes.length ? `<p class="meta notes">${notes.join('<span class="sep" aria-hidden="true"></span>')}</p>` : ""}
        ${twin}
        ${reviewHtml(i)}
        ${targetsHtml(i)}
        ${i.status === "uploading" || busyTarget(i) ? progressHtml(i) : ""}
        ${i.status === "error" ? errorHtml(i.error, i.run_url) : ""}
        <div class="item-foot">
          ${auto ? `<span class="badge up-badge"><span class="up-dot" aria-hidden="true"></span>${esc(auto.badge)}</span>` : badgeHtml(label, cls, ic)}
          <div class="btns">
            ${cutsButton(i)}
            ${i.status !== "uploading" ? `<button class="ghost small act-edit" data-act="edit">${icon("pen")}Editar</button>` : ""}
            ${i.status === "ready" ? `<button class="ghost small" data-act="unapprove">Voltar a rascunho</button>` : ""}
            ${i.status === "new" && i.auto_approve ? `<button class="ghost small" data-act="noautoup">Cancelar envio</button>` : ""}
            ${i.status === "done" && !i.targets?.facebook ? `<button class="ghost small" data-act="facebook">${icon("up")}Postar no Facebook</button>` : ""}
            ${i.status === "done" ? `<a class="btn ghost small" href="${esc(storyUrl(i))}">${icon("image")}Fazer story</a>` : ""}
            ${i.status === "done" ? `<button class="ghost small" data-act="reupload">Enviar de novo</button>` : ""}
            ${i.status === "draft" && dupOf(i) ? `<button class="ghost small" data-act="unwait">${icon("trash")}Remover</button>
              <button class="ghost small" data-act="approve">${icon("up")}Enviar mesmo assim</button>` : ""}
            ${i.status === "draft" && !dupOf(i) ? `<button class="primary bili small" data-act="approve">${icon("up")}Upar para a Bilibili</button>` : ""}
            ${i.status === "error" ? `<button class="primary small" data-act="retry">${icon("refresh")}Tentar de novo</button>` : ""}
            ${needsAttention(i) ? `<button class="ghost small" data-act="dismiss" title="Some dos avisos; volta se aparecer outro problema">${icon("x")}Dispensar aviso</button>` : ""}
            ${!["uploading", "waiting"].includes(i.status) && !(i.status === "draft" && dupOf(i)) ? `<button class="ghost small danger" data-act="remove" title="Tira só da lista do site; nada é apagado na Bilibili">${icon("trash")}Remover</button>` : ""}
            ${bv ? `<button class="ghost small" data-act="mark-sent">${icon("check")}Marcar como enviado</button>` : ""}
            ${i.status === "waiting" ? `<button class="ghost small" data-act="unwait">${icon("trash")}Remover</button>
              <button class="${bv ? "ghost" : "primary bili"} small" data-act="start">${icon("up")}${bv ? "Subir mesmo assim" : "Subir para a Bilibili"}</button>` : ""}
          </div>
        </div>
      </div>
    </article>`;
}

// ------------------------------------------------------------------ lista de espera
// Um grupo por playlist (abre e fecha), mosaico de capas, selos "novo" e "parado há dias"
const WAIT_OPEN_KEY = "vitrine.waitOpen";
const SEEN_KEY = "vitrine.seenWait";
const STALE_DAYS = 7;

function readJson(key, fallback) {
  try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch (_) { return fallback; }
}

// "Novo" = vídeo na espera que este navegador ainda não mostrou na tela.
// A lista de vistos é lida uma vez ao abrir a página: o selo fica até a próxima visita.
state.seenAtLoad = (() => { const v = readJson(SEEN_KEY, null); return Array.isArray(v) ? new Set(v) : null; })();
state.seenNow = new Set(state.seenAtLoad || []);

/** Na primeira visita depois desta mudança, o que já está na espera conta como visto. */
function seedSeen() {
  if (state.seenAtLoad || !state.loadedOnce) return;
  const ids = state.queue.items.filter(FILTERS.waiting).map((i) => i.id);
  state.seenAtLoad = new Set(ids);
  state.seenNow = new Set(ids);
  saveSeen();
}

function saveSeen() {
  // Guarda só o que ainda está na fila, para a lista não crescer para sempre
  const live = new Set(state.queue.items.map((i) => i.id));
  try { localStorage.setItem(SEEN_KEY, JSON.stringify([...state.seenNow].filter((id) => live.has(id)))); } catch (_) {}
}

const isNewWaiting = (i) => i.status === "waiting" && !!state.seenAtLoad && !state.seenAtLoad.has(i.id);

function staleDays(i) {
  const t = new Date(i.created_at || 0).getTime();
  const d = t ? Math.floor((Date.now() - t) / DAY) : 0;
  return d >= STALE_DAYS ? d : 0;
}

function waitBadges(i) {
  const out = [];
  if (isNewWaiting(i)) out.push(`<span class="wbadge new">novo</span>`);
  const d = staleDays(i);
  if (d) out.push(`<span class="wbadge old" title="Na lista de espera desde ${esc(new Date(i.created_at).toLocaleDateString("pt-BR"))}">parado há ${d} dias</span>`);
  return out.join(" ");
}

/** Marca como visto o vídeo que ficou pelo menos meio segundo na tela. */
let seenObserver = null, seenSaveTimer = null;
function watchSeen(box) {
  if (!("IntersectionObserver" in window) || !state.seenAtLoad) return;
  if (!seenObserver) {
    const timers = new Map();
    seenObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const id = en.target.dataset.id;
        if (en.isIntersecting) {
          if (!timers.has(id)) timers.set(id, setTimeout(() => {
            timers.delete(id);
            if (state.seenNow.has(id)) return;
            state.seenNow.add(id);
            clearTimeout(seenSaveTimer);
            seenSaveTimer = setTimeout(saveSeen, 400);
          }, 500));
        } else { clearTimeout(timers.get(id)); timers.delete(id); }
      }
    }, { threshold: 0.6 });
  }
  seenObserver.disconnect();
  box.querySelectorAll(".wb-body .item").forEach((el) => { if (!state.seenNow.has(el.dataset.id)) seenObserver.observe(el); });
}

/** Separa a espera por playlist; vídeos colados um a um ficam juntos no fim. */
function waitBlocks(list) {
  const map = new Map();
  for (const i of list) {
    const key = i.catalog || "_solo";
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(i);
  }
  const blocks = [...map].map(([key, items]) => ({
    key, items,
    name: key === "_solo" ? "Colados um a um" : playlistName(items),
    url: items.find((i) => i.catalog_url)?.catalog_url || "",
    since: items.reduce((m, i) => (i.created_at && (!m || i.created_at < m) ? i.created_at : m), ""),
  }));
  return blocks.filter((b) => b.key !== "_solo").concat(blocks.filter((b) => b.key === "_solo"));
}

/** Nome da playlist; nos vídeos antigos (sem o nome guardado) usa o começo comum dos títulos. */
function playlistName(items) {
  const saved = items.find((i) => i.catalog_title)?.catalog_title;
  if (saved) return saved;
  const titles = items.map((i) => i.title || i.yt?.title || "").filter(Boolean);
  if (titles.length < 2) return "Playlist";
  let p = titles.reduce((a, t) => { let k = 0; while (k < a.length && k < t.length && a[k].toLowerCase() === t[k].toLowerCase()) k++; return a.slice(0, k); });
  // Não corta palavra no meio
  if (titles.some((t) => t.length > p.length && /\w/.test(t[p.length]))) p = p.replace(/\S*$/, "");
  p = p.replace(/[\s:|\-–—·,.!?]+$/, "").trim();
  return p.length >= 4 ? `Playlist: ${p}` : "Playlist";
}

function isWaitOpen(key, total) {
  const m = readJson(WAIT_OPEN_KEY, {});
  return key in m ? !!m[key] : total === 1; // com um grupo só, começa aberto
}

/** Capa pequena com título; ao passar o mouse (ou tocar) aparecem Subir e Remover. */
function tileHtml(i) {
  const thumb = i.cover && !["youtube", "none"].includes(i.cover) ? repoFileUrl(i.cover) : ytThumb(i);
  const vid = youtubeId(i.url);
  const title = i.title || i.yt?.title || i.url;
  const needsTitle = !i.title && !i.yt?.title && vid;
  const dur = fmtDuration(i.yt?.duration);
  const d = staleDays(i);
  return `<article class="item tile" data-id="${esc(i.id)}" aria-labelledby="t-${esc(i.id)}">
      <div class="tile-cover"><div class="thumb${thumb ? "" : " noimg"}">
        ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">` : ""}
        ${dur ? `<span class="dur"><span class="sr-only">Duração </span>${dur}</span>` : ""}
        ${isNewWaiting(i) ? `<span class="tile-new">novo</span>` : ""}
      </div>
      <div class="tile-acts">
        <button class="primary bili small" data-act="start">${icon("up")}Subir</button>
        <button class="ghost small" data-act="unwait" aria-label="Remover da lista de espera" title="Remover da lista de espera">${icon("trash")}<span class="tile-lbl">Remover</span></button>
      </div></div>
      <h3 id="t-${esc(i.id)}" class="clamp" title="${esc(title)}"${needsTitle ? ` data-oembed="${esc(vid)}"` : ""}>${esc(title)}</h3>
      ${i.kind === "short" ? `<span class="wbadge kind-short" title="${i.origin === "editor" ? "Vídeo vertical montado no Editor" : "Short do YouTube (vídeo vertical)"}">Short</span>` : ""}
      ${i.origin === "editor" ? `<span class="wbadge kind-editor" title="Montado no Editor de vídeos">Editor</span>` : ""}
      ${d ? `<span class="wbadge old">parado há ${d} dias</span>` : ""}
      ${onBili(i) ? `<span class="wbadge onbili" title="Já está na sua conta da Bilibili (${esc(onBili(i))})">já na Bilibili</span>` : ""}
    </article>`;
}

function waitingHtml(list, name) {
  const mosaic = state.view === "grid" && !M.on(); // na visão em grade, a espera vira um mosaico de capas
  const blocks = waitBlocks(list);
  const body = (items) => `<div class="wb-body${mosaic ? " mosaic" : ""}">${items.map(mosaic ? tileHtml : itemHtml).join("")}</div>`;
  const head = `<div class="grp grp-wait" data-grp="waiting">
      <h3>${name} <b>${list.length}</b></h3>
      <span class="muted small grp-hint">Nada é baixado nem enviado até você clicar em Subir, revisar e aprovar</span>
    </div>${biliNoticeHtml(list)}`;
  // Só vídeos colados um a um: sem grupos, como antes
  if (blocks.length === 1 && blocks[0].key === "_solo") return head + body(list);
  return head + blocks.map((b) => {
    const open = isWaitOpen(b.key, blocks.length);
    const n = b.items.length;
    const fresh = b.items.filter(isNewWaiting).length;
    const stale = b.items.filter(staleDays).length;
    const since = !b.since ? "" : new Date(b.since).toDateString() === new Date().toDateString() ? "hoje"
      : new Date(b.since).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" });
    const strip = open ? "" : `<span class="wb-strip" aria-hidden="true">${b.items.slice(0, 5).map((i) => {
      const t = ytThumb(i);
      return `<span class="thumb">${t ? `<img src="${esc(t)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">` : ""}</span>`;
    }).join("")}</span>`;
    return `<section class="wblock${open ? " open" : ""}" data-wblock="${esc(b.key)}" aria-label="${esc(b.name)}">
      <div class="wb-head">
        <button type="button" class="wb-toggle" data-wact="toggle" aria-expanded="${open}">
          ${icon("right")}<span class="wb-name">${esc(b.name)}</span><b>${n}</b>
          ${fresh ? `<span class="wbadge new">${fresh === 1 ? "1 novo" : `${fresh} novos`}</span>` : ""}
          ${stale && !open ? `<span class="wbadge old">${stale === 1 ? "1 parado" : `${stale} parados`}</span>` : ""}
          ${since ? `<span class="muted small wb-since">${since === "hoje" ? "chegou hoje" : `desde ${since}`}</span>` : ""}
        </button>
        ${strip}
        <details class="wb-menu">
          <summary aria-label="Mais ações de ${esc(b.name)}" title="Mais ações">${icon("dots")}</summary>
          <div class="wb-pop" role="menu">
            ${b.url ? `<a href="${esc(b.url)}" target="_blank" rel="noopener" role="menuitem">${icon("external")}Abrir a playlist no YouTube</a>` : ""}
            <button type="button" class="danger" role="menuitem" data-wact="remove-all">${icon("trash")}Tirar ${n === 1 ? "o vídeo" : `os ${n}`} da espera</button>
          </div>
        </details>
      </div>
      ${open ? body(b.items) : ""}
    </section>`;
  }).join("");
}

/** Aviso no topo da espera: quantos já estão na conta da Bilibili, com "Marcar como enviados". */
function biliNoticeHtml(list) {
  const on = list.filter(onBili);
  if (!on.length) return "";
  const when = bili.checkedAt ? ` Lista da Bilibili conferida ${fmtAgo(bili.checkedAt)}.` : "";
  return `<div class="bili-notice" role="status">
      <p>${on.length === 1 ? "1 vídeo da lista de espera já está" : `${on.length} vídeos da lista de espera já estão`} na sua conta da Bilibili
        (pelo link do YouTube ou pelo título).<span class="muted small">${when}</span></p>
      <button type="button" class="ghost small" data-wact="mark-sent-all">${icon("check")}Marcar ${on.length === 1 ? "como enviado" : `os ${on.length} como enviados`}</button>
    </div>`;
}

function waitAction(el) {
  const act = el.dataset.wact;
  if (act === "mark-sent-all") {
    const ids = state.queue.items.filter((i) => i.status === "waiting" && onBili(i)).map((i) => i.id);
    if (ids.length) markSent(ids);
    return;
  }
  if (act === "goto-wait") {
    setFilter("waiting");
    return;
  }
  const key = el.closest("[data-wblock]")?.dataset.wblock;
  if (!key) return;
  if (act === "toggle") {
    const m = readJson(WAIT_OPEN_KEY, {});
    const total = document.querySelectorAll("#queue [data-wblock]").length;
    m[key] = !isWaitOpen(key, total);
    try { localStorage.setItem(WAIT_OPEN_KEY, JSON.stringify(m)); } catch (_) {}
    render();
    $(`#queue [data-wblock="${CSS.escape(key)}"] .wb-toggle`)?.focus();
  } else if (act === "remove-all") {
    const ids = state.queue.items.filter((i) => i.status === "waiting" && (i.catalog || "_solo") === key).map((i) => i.id);
    if (!ids.length) return;
    removeLater(ids, ids.length === 1 ? "1 vídeo saiu da lista de espera." : `${ids.length} vídeos saíram da lista de espera.`);
  }
}

/** Números do topo: no celular viram atalhos; no computador entram na linha de situação. */
function renderStats() {
  const all = state.queue.items;
  const pend = all.filter(FILTERS.active).length;
  const up = all.filter((i) => i.status === "uploading");
  const pct = up.length && typeof state.progress?.percent === "number" ? ` · ${Math.round(state.progress.percent)}%` : "";
  const week = all.filter((i) => i.status === "done" && i.uploaded_at && Date.now() - new Date(i.uploaded_at).getTime() < 7 * DAY).length;
  const cuts = state.shorts.reduce((n, j) => n + (j.clips || []).filter((c) => c.status === "done").length, 0);
  state.counts = { pend, up: up.length, week, cuts };
  M.setCuts(state.shorts.reduce((n, j) => n + (j.clips || []).filter((c) => c.status === "suggested" && !c.saved_at).length, 0));
  $("#stats").innerHTML = M.on() ? phoneStats(state.counts, pct) : "";
}

/** Título da aba e ícone com ponto rosa enquanto algo está subindo. */
function updateTabStatus() {
  const up = state.queue.items.some((i) => i.status === "uploading");
  const nAuto = up ? 0 : state.queue.items.filter((i) => autoInfo(i)).length;
  const p = state.progress;
  const pct = up && typeof p?.percent === "number" ? `${Math.round(p.percent)}% ` : "";
  document.title = up ? `${pct}enviando · Vitrine` : nAuto ? `⏳ Subindo ${nAuto === 1 ? "1 vídeo" : `${nAuto} vídeos`} · Vitrine` : "Vitrine";
  const link = document.querySelector('link[rel="icon"]');
  if (!link) return;
  if (up || nAuto) {
    link.href = "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#101114"/><g transform="translate(64 64) scale(8)"><rect x="4" y="12" width="12" height="24" rx="3" fill="#c4b5fd"/><rect x="18" y="6" width="12" height="36" rx="3" fill="#8b5cf6"/><rect x="32" y="12" width="12" height="24" rx="3" fill="#c4b5fd"/><path d="M22 19v10l7-5z" fill="#fff"/></g><circle cx="410" cy="102" r="96" fill="#fb7299" stroke="#101114" stroke-width="28"/></svg>`);
  } else if (!link.href.endsWith("icons/icon.svg")) {
    link.href = "icons/icon.svg";
  }
}

/** Desenha só o que mudou: quem ficou igual continua o mesmo elemento (não pisca, não perde o foco nem a imagem). */
const painted = new WeakMap(); // elemento -> o HTML de que ele veio
function paintInto(box, html) {
  const f = document.activeElement;
  const focus = box.contains(f) && f !== box ? { id: f.closest(".item")?.dataset.id, act: f.dataset.act || f.dataset.mact, pick: f.matches("[data-pick]") } : null;
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  const old = new Map();
  for (const el of box.children) { const h = painted.get(el); if (h) old.set(h, [...(old.get(h) || []), el]); }
  let cur = box.firstChild;
  for (const el of [...tpl.content.children]) {
    const h = el.outerHTML;
    const same = old.get(h)?.shift();
    const use = same || el;
    if (!same) painted.set(el, h);
    if (use === cur) cur = cur.nextSibling;
    else box.insertBefore(use, cur);
  }
  while (cur) { const n = cur.nextSibling; cur.remove(); cur = n; }
  if (focus?.id && !box.contains(document.activeElement)) {
    const el = box.querySelector(`.item[data-id="${CSS.escape(focus.id)}"]`);
    (focus.pick ? el?.querySelector("[data-pick]") : focus.act && el?.querySelector(`[data-act="${focus.act}"], [data-mact="${focus.act}"]`))?.focus({ preventScroll: true });
  }
}

const storyUrl = (i) => `stories.html?url=${encodeURIComponent(i.url)}&modelo=novo`;

/** Vídeo enviado, no computador: uma linha. "Detalhes" abre o cartão completo no lugar. */
function doneRowHtml(i) {
  const refused = ["rejected", "blocked", "failed"].includes(i.review?.kind);
  const bad = busyTarget(i) || Object.values(i.targets || {}).some((t) => t?.status === "error");
  if (i.status !== "done" || bad || state.openRow === i.id) {
    return state.openRow === i.id ? itemHtml(i).replace('<div class="btns">', `<div class="btns"><button type="button" class="ghost small" data-act="row">${icon("up2")}Fechar detalhes</button>`) : itemHtml(i);
  }
  const title = i.title || i.yt?.title || i.url;
  const thumb = i.cover && !["youtube", "none"].includes(i.cover) ? repoFileUrl(i.cover) : ytThumb(i);
  const [rl, rc, ri] = REVIEW_KIND[i.review?.kind] || ["Enviado", "done", "check"];
  const day = i.uploaded_at ? timeHtml(i.uploaded_at, new Date(i.uploaded_at).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })) : "";
  return `<article class="item drow${state.selected.has(i.id) ? " sel" : ""}" data-id="${esc(i.id)}" aria-labelledby="t-${esc(i.id)}">
      <label class="pick" title="Selecionar (Shift+clique marca um intervalo)"><input type="checkbox" data-pick${state.selected.has(i.id) ? " checked" : ""}><span class="sr-only">Selecionar ${esc(title)}</span></label>
      <div class="thumb${thumb ? "" : " noimg"}">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">` : ""}</div>
      <div class="drow-t"><h3 id="t-${esc(i.id)}" title="${esc(title)}">${i.kind === "short" ? `<span class="wbadge kind-short">Short</span> ` : ""}${i.origin === "editor" ? `<span class="wbadge kind-editor">Editor</span> ` : ""}${esc(title)}</h3>${refused ? `<small class="drow-why">${esc(reviewWhy(i.review) || "A Bilibili não disse o motivo")}</small>` : ""}</div>
      ${viewsHtml(i) || "<span></span>"}
      <span class="muted small drow-day">${day}</span>
      ${badgeHtml(rl.replace(" na Bilibili", ""), rc, ri)}
      <div class="btns">
        ${i.bvid ? `<a class="btn ghost small icon-only" href="https://www.bilibili.com/video/${esc(i.bvid)}" target="_blank" rel="noopener" aria-label="Ver na Bilibili" title="Ver na Bilibili (${esc(i.bvid)})">${icon("external")}</a>` : ""}
        <a class="btn ghost small icon-only" href="${esc(storyUrl(i))}" aria-label="Fazer story" title="Fazer story com a capa deste vídeo">${icon("image")}</a>
        <button type="button" class="ghost small icon-only" data-act="row" aria-label="Detalhes e mais ações" title="Detalhes e mais ações">${icon("dots")}</button>
      </div>
    </article>`;
}

function render() {
  const all = state.queue.items;
  seedSeen();
  // Primeira vez depois que a espera ganhou aba própria: se só há vídeos na espera, abre nela
  if (!state.filterChecked && state.loadedOnce) {
    state.filterChecked = true;
    if (state.filter === "active" && !all.some(FILTERS.active) && all.some(FILTERS.waiting)) state.filter = "waiting";
  }
  for (const b of document.querySelectorAll(".seg [data-filter]")) {
    const k = b.dataset.filter, n = all.filter(FILTERS[k]).length, on = !state.q && k === state.filter;
    b.setAttribute("aria-pressed", String(on));
    $(`#cnt-${k}`).textContent = n || ""; // zero não aparece; aba vazia também não, a não ser a aberta
    b.hidden = !n && k !== "all" && k !== state.filter;
  }
  document.querySelectorAll(".view-toggle [data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === state.view)));
  renderStats();
  updateTabStatus();
  renderStrip();
  renderDock();
  renderFresh();
  renderRecent();
  renderSuggest();
  renderYtShorts();
  renderSide();
  const phone = M.on();
  phoneQueueTools();
  const items = doneFilter([...all].reverse().filter(FILTERS[state.filter] || FILTERS.active));
  const box = $("#queue");
  box.setAttribute("aria-busy", "false");
  box.classList.toggle("grid", state.view === "grid" && !phone);
  // Movimento: só quando a lista mudou de verdade (entrou, saiu ou mudou de status)
  const sig = `${phone}|${state.q || ""}|${state.shown || 0}|${state.filter}|${state.dgame}|${state.dsit}|${state.view}|${localStorage.getItem(WAIT_OPEN_KEY) || ""}|` + items.map((i) => `${i.id}:${i.status}`).join(",");
  const changed = state.sig !== undefined && state.sig !== sig;
  state.sig = sig;
  const prevIds = state.seenIds;
  state.seenIds = new Set(all.map((i) => i.id));
  const animate = changed && !reduceMotion() && !document.hidden;
  state.vtNames = animate && !!document.startViewTransition && items.length <= 60;
  const paint = (html) => {
    paintInto(box, html);
    if (animate && prevIds) box.querySelectorAll(".item").forEach((el) => { if (!prevIds.has(el.dataset.id)) el.classList.add("enter"); });
    syncPicks();
    watchSeen(box);
    // Itens na espera ainda não têm os dados do YouTube: mostra o título pelo oEmbed
    box.querySelectorAll("[data-oembed]").forEach((el) => {
      fetchYtTitle(el.dataset.oembed).then((info) => {
        if (!info || !el.isConnected) return;
        el.textContent = info.title;
        el.title = info.title;
      });
    });
  };
  const show = (html) => {
    if (!state.vtNames) return paint(html);
    try { document.startViewTransition(() => paint(html)); } catch (_) { paint(html); }
  };
  const rows = phone ? phoneItemHtml : state.view === "grid" ? itemHtml : doneRowHtml; // Enviados: uma linha por vídeo
  if (state.q) { show(searchHtml(rows)); return; }
  if (!items.length) { show(emptyHtml()); return; }
  if (state.filter === "done") { show(doneListHtml(items, rows)); return; }
  // Agrupa por situação; um vídeo entra só no primeiro grupo que combina
  const left = new Set(items);
  const html = [];
  // Próximo a subir: os que vão subir sozinhos ficam num bloco destacado no topo
  const nxt = items.filter((i) => autoInfo(i));
  if (nxt.length) {
    nxt.forEach((i) => left.delete(i));
    html.push(`<section class="next-up" aria-label="Próximo a subir"><h3 class="grp next-grp"><span class="strip-dot" aria-hidden="true"></span>Próximo a subir <b>${nxt.length}</b></h3>${nxt.map(itemHtml).join("")}</section>`);
  }
  for (const [key, name, test] of GROUPS) {
    const g = items.filter((i) => left.has(i) && test(i));
    if (!g.length) continue;
    g.forEach((i) => left.delete(i));
    if (key === "waiting") { html.push(waitingHtml(g, name)); continue; }
    if (key === "done") { html.push(`<h3 class="grp" data-grp="done">${name} <b>${g.length}</b></h3>${phoneDoneHtml(g, rows)}`); continue; }
    if (state.filter !== "done" && state.view !== "grid") html.push(`<h3 class="grp" data-grp="${key}">${name} <b>${g.length}</b></h3>`);
    html.push(g.map(itemHtml).join(""));
  }
  if (left.size) html.push([...left].map(itemHtml).join(""));
  show(html.join(""));
}

// ------------------------------------------------------------------ actions
async function refresh() {
  $("#btn-refresh").classList.add("loading");
  try {
    await flushOutbox();
    await Promise.all([loadQueue(), loadShorts(), loadCatalog().catch(() => {}), loadBiliList(), loadRecent(), loadSuggest(), loadYtShorts(), loadViews()]);
    if (state.queue.items.some((i) => i.status === "uploading" || busyTarget(i))) await loadProgress();
    if (catalog.requests.some((r) => r.status === "ready") && !profiles.loaded) await loadProfiles().catch(() => { profiles.loaded = true; });
    state.lastRefresh = Date.now();
    cachePut("fila", { queue: state.raw, shorts: state.shorts, bili: bili.raw, recent: recent.data, suggest: sug.data, ytshorts: yts.data, views: { map: views.map, at: views.at } });
    state.tokenBad = false;
    state.offline = false;
    await loadRuns();
    state.loadedOnce = true;
    render();
    renderHealth();
    renderCatalog();
  } catch (e) {
    const f = friendlyError(e.message);
    // Sem internet: avisa uma vez só, não a cada tentativa
    if (!isOffline(e) || !state.offline) toast(e.status ? `${f.title}. ${f.hint}` : e.message, true);
    if (isOffline(e)) { state.offline = true; renderStrip(); }
    if (e.status === 401) { state.tokenBad = true; state.loadedOnce = true; }
    if (e.status === 401 || e.status === 404) showSettings(true);
  } finally {
    $("#btn-refresh").classList.remove("loading");
  }
}

/** Item da fila (qualquer status) com esse vídeo do YouTube. */
function queuedByVid(vid) {
  return state.queue.items.find((i) => (i.yt?.id || youtubeId(i.url)) === vid) || null;
}

/** Por que esse vídeo não entra de novo ("" se pode entrar). */
function dupWhy(it, vid) {
  if (!it) {
    const bv = vid && biliMatch(vid, oembedTitles.get(vid));
    return bv ? `já está na Bilibili (${bv})` : "";
  }
  if (it.status === "done") return "já enviado para a Bilibili";
  if (it.status === "waiting") return "já está na lista de espera";
  return "já está na fila";
}

async function addUrls() {
  const lines = $("#add-urls").value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  const lists = lines.filter(catalogUrl);
  const invalid = lines.filter((l) => !youtubeId(l) && !catalogUrl(l));
  // Tira os repetidos: já enviados, já na lista de espera/fila ou colados duas vezes
  const seen = new Set(), skipped = {};
  const valid = lines.filter((l) => {
    const vid = youtubeId(l);
    if (!vid) return false;
    const why = dupWhy(queuedByVid(vid), vid) || (seen.has(vid) ? "repetido na caixa" : "");
    seen.add(vid);
    if (why) { const k = why.startsWith("já está na Bilibili") ? "já está na Bilibili" : why; skipped[k] = (skipped[k] || 0) + 1; }
    return !why;
  });
  const skippedMsg = Object.entries(skipped).map(([why, n]) => `${n} ${why}`).join(", ");
  if (!valid.length && !lists.length) {
    if (skippedMsg) { $("#add-urls").value = invalid.join("\n"); renderLinkPreviews(); toast(`Nada novo para adicionar: ${skippedMsg}.`, true); }
    else toast("Nenhum link do YouTube válido.", true);
    return;
  }
  $("#add-btn").disabled = true;
  try {
    if (lists.length) {
      await addCatalogUrls(lists);
      if (!valid.length) {
        $("#add-urls").value = invalid.join("\n");
        renderLinkPreviews();
        if (!invalid.length) setAddSheet(false);
        toast(`Listando os vídeos de ${lists.length === 1 ? "1 playlist/canal" : `${lists.length} playlists/canais`}. Em 1 a 2 minutos você escolhe quais vão para a lista de espera.` +
          (skippedMsg ? ` Ficaram de fora: ${skippedMsg}.` : ""));
        $("#catalog").scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }
    await mutateQueue((q) => {
      const have = new Set(q.items.map((i) => i.yt?.id || youtubeId(i.url)));
      for (const url of valid) {
        if (have.has(youtubeId(url))) continue; // entrou por outro aparelho nesse meio-tempo
        q.items.push({
          id: newId(), url, status: "waiting", auto_approve: false, created_at: new Date().toISOString(),
          title: "", desc: "", tags: [], tid: 171, copyright: 1, cover: "youtube", publish_at: null,
        });
      }
    }, `fila: ${valid.length} vídeo(s) na lista de espera`, { run: false });
    $("#add-urls").value = invalid.join("\n");
    renderLinkPreviews();
    if (!invalid.length) setAddSheet(false);
    toast(`${valid.length} vídeo(s) na lista de espera. Clique em Subir em cada um para revisar e começar.` +
      (lists.length ? ` ${lists.length} playlist(s)/canal(is) sendo listados no Catálogo antigo.` : "") +
      (skippedMsg ? ` Ficaram de fora: ${skippedMsg}.` : "") +
      (invalid.length ? ` ${invalid.length} link(s) inválido(s) ficaram na caixa.` : ""));
  } catch (e) {
    toast(e.message, true);
  } finally {
    $("#add-btn").disabled = false;
  }
}

const canReview = (it) => !!it && !["done", "uploading"].includes(it.status);

/** "Revisar e subir": abre a revisão na hora; os vídeos entram na espera por trás. Vários links: um depois do outro. */
function reviewUrls() {
  const lines = addLines();
  const lists = lines.filter(catalogUrl), rest = lines.filter((l) => !youtubeId(l) && !catalogUrl(l));
  const open = [], fresh = [], skipped = [];
  for (const vid of new Set(lines.map(youtubeId).filter(Boolean))) {
    const it = queuedByVid(vid), why = dupWhy(it, vid);
    if (canReview(it)) open.push(vid);
    else if (why) skipped.push(why);
    else { open.push(vid); fresh.push({ id: vid, title: oembedTitles.get(vid) || "" }); }
  }
  if (!open.length) { toast(skipped.length ? `Nada para revisar: ${skipped[0]}.` : "Cole o link de um vídeo do YouTube.", true); return; }
  $("#add-urls").value = [...lists, ...rest].join("\n");
  renderLinkPreviews();
  if (fresh.length) waitVideos(fresh, { silent: true });
  const ids = open.map((v) => queuedByVid(v)?.id).filter(Boolean);
  if (ids.length > 1) state.edList = ids;
  openEditor(ids[0]);
  if (lists.length) toast("A playlist ficou na caixa: clique em Pôr na espera para listar os vídeos dela.");
  else if (skipped.length) toast(`${skipped.length === 1 ? "1 link ficou" : `${skipped.length} links ficaram`} de fora: ${skipped[0]}.`);
}

/** Remove da lista de espera, com "Desfazer". */
function removeWaiting(id) {
  const it = state.queue.items.find((x) => x.id === id);
  if (!it) return;
  removeLater([id], it.status === "waiting" ? "Removido da lista de espera." : "Removido da fila.");
}

// ------------------------------------------------------------------ prévia dos links e caixa de adicionar
const oembedCache = new Map();
const oembedTitles = new Map(); // id do YouTube -> título, para reconhecer na Bilibili pelo título

/** Título do vídeo pelo oEmbed público do YouTube (sem token). Falha em silêncio. */
function fetchYtTitle(id) {
  if (!oembedCache.has(id)) {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`;
    oembedCache.set(id, fetch(url).then((r) => (r.ok ? r.json() : null)).then((j) => {
      if (j?.title) oembedTitles.set(id, j.title);
      return j && { title: j.title, author: j.author_name };
    }).catch(() => null));
  }
  return oembedCache.get(id);
}

function addLines() {
  return $("#add-urls").value.split(/\s+/).map((s) => s.trim()).filter(Boolean);
}

function renderLinkPreviews() {
  growAdd();
  const lines = addLines();
  const box = $("#link-previews");
  const seen = new Set();
  let valid = 0, lists = 0, review = 0;
  box.innerHTML = lines.slice(0, 20).map((line, n) => {
    const id = youtubeId(line);
    if (!id && catalogUrl(line)) {
      lists++;
      return `<div class="lnk list" data-line="${n}"><div class="thumb noimg"></div><div><p class="lnk-title">Playlist ou canal</p>
        <p class="lnk-sub">A Vitrine lista os vídeos e você escolhe quais vão para a lista de espera</p></div>
        <button type="button" class="ghost icon-only" data-rm="${n}" aria-label="Remover este link">${icon("x")}</button></div>`;
    }
    if (!id) {
      return `<div class="lnk bad" data-line="${n}"><div class="thumb noimg"></div><div><p class="lnk-title">Link inválido</p><p class="lnk-sub">${esc(line)}</p></div>
        <button type="button" class="ghost icon-only" data-rm="${n}" aria-label="Remover este link">${icon("x")}</button></div>`;
    }
    const why = dupWhy(queuedByVid(id), id) || (seen.has(id) ? "repetido na caixa" : "");
    const dup = !!why;
    seen.add(id);
    if (!dup) valid++;
    if (!dup || canReview(queuedByVid(id))) review++;
    return `<div class="lnk${dup ? " dup" : ""}" data-line="${n}" data-vid="${esc(id)}">
        <div class="thumb"><img src="https://i.ytimg.com/vi/${esc(id)}/mqdefault.jpg" alt="" onerror="this.parentNode.classList.add('noimg')"></div>
        <div><p class="lnk-title clamp">Vídeo do YouTube</p><p class="lnk-sub">${dup ? `${esc(why)}, fica de fora` : esc(id)}</p></div>
        <button type="button" class="ghost icon-only" data-rm="${n}" aria-label="Remover este link">${icon("x")}</button></div>`;
  }).join("");
  $("#add-btn-label").textContent = lists && !valid ? (lists > 1 ? `Listar ${lists} playlists` : "Listar os vídeos")
    : valid > 1 ? `Pôr ${valid} na espera` : "Pôr na espera";
  $("#add-review-label").textContent = review > 1 ? `Revisar os ${review}` : "Revisar e subir";
  $("#add-review").disabled = !review;
  box.querySelectorAll("[data-vid]").forEach((el) => {
    fetchYtTitle(el.dataset.vid).then((info) => {
      if (!info || !el.isConnected) return;
      el.querySelector(".lnk-title").textContent = info.title;
      if (!el.classList.contains("dup")) {
        const why = !queuedByVid(el.dataset.vid) && dupWhy(null, el.dataset.vid);
        if (why) renderLinkPreviews(); // reconhecido na Bilibili pelo título: refaz a prévia e o botão
        else el.querySelector(".lnk-sub").textContent = info.author || "";
      }
    });
  });
}

/** A caixa de adicionar tem uma linha e cresce conforme os links colados (até 8 linhas). */
function growAdd() {
  const ta = $("#add-urls");
  ta.style.height = "auto";
  ta.style.height = `${Math.min(ta.scrollHeight + 2, 220)}px`;
  $("#add").classList.toggle("multi", ta.value.includes("\n") || ta.scrollHeight > 60);
}

function removeLine(n) {
  const lines = addLines();
  lines.splice(n, 1);
  $("#add-urls").value = lines.join("\n");
  renderLinkPreviews();
  growAdd();
}

/** A caixa de adicionar fica direto na página (no celular também): abrir = rolar até ela e focar o campo. */
function setAddSheet(open) {
  if (!open) return;
  $("#add").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center" });
  setTimeout(() => $("#add-urls").focus({ preventScroll: true }), 50);
}

// ------------------------------------------------------------------ tags como etiquetas
function editorTags() {
  return parseTags($("#ed-tags").value);
}

function setEditorTags(tags) {
  $("#ed-tags").value = tags.join(", ");
  renderTagPills();
  updateCounters();
  renderProfiles();
}

function renderTagPills() {
  $("#ed-tag-pills").innerHTML = editorTags().map((t, n) =>
    `<span class="pill">${esc(t)}<button type="button" data-tag-rm="${n}" aria-label="Remover a tag ${esc(t)}">${icon("x")}</button></span>`).join("");
  const full = editorTags().length >= 12;
  $("#ed-tag-new").disabled = full;
  $("#ed-tag-new").placeholder = full ? "limite de 12 tags" : editorTags().length ? "mais uma…" : M.on() ? "nova tag" : "digite e aperte Enter";
}

function commitTagInput() {
  const inp = $("#ed-tag-new");
  const parts = inp.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length) { inp.value = ""; return; }
  setEditorTags(parseTags([...editorTags(), ...parts].join(",")));
  inp.value = "";
}

// ------------------------------------------------------------------ perfis de tags
// Ficam no repositório (data/tag-profiles.json) para valer em qualquer aparelho.
// Fora de queue/ de propósito: gravar ali dispararia o processamento da fila.
const PROFILES_PATH = "data/tag-profiles.json";
const profiles = { list: [], sha: null, loaded: false };

async function loadProfiles() {
  try {
    const f = await gh(`/contents/${PROFILES_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    profiles.list = (JSON.parse(b64decodeUtf8(f.content)).profiles || [])
      .filter((p) => p && p.name && Array.isArray(p.tags));
    profiles.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    profiles.list = [];
    profiles.sha = null;
  }
  profiles.loaded = true;
}

/** Lê a versão mais nova dos perfis, aplica `fn` e grava. Repete em caso de conflito. */
async function mutateProfiles(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await loadProfiles();
    fn(profiles.list);
    profiles.list.sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
    try {
      const body = { message, branch: BRANCH, content: b64encodeUtf8(JSON.stringify({ profiles: profiles.list }, null, 2) + "\n") };
      if (profiles.sha) body.sha = profiles.sha;
      const res = await gh(`/contents/${PROFILES_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      profiles.sha = res.content.sha;
      renderProfiles();
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar os perfis. Tente de novo.");
}

function renderProfiles() {
  const box = $("#tag-profiles");
  if (!profiles.loaded) { box.innerHTML = `<span class="muted small">Carregando perfis…</span>`; return; }
  const cur = editorTags().join(",").toLowerCase();
  box.innerHTML = profiles.list.length
    ? profiles.list.map((p, n) => {
      const on = p.tags.join(",").toLowerCase() === cur && cur;
      return `<span class="tprof${on ? " on" : ""}">
          <button type="button" class="tprof-apply" data-prof="${n}" title="${esc(p.tags.join(", "))}" aria-pressed="${!!on}">${icon("list")}${esc(p.name)} <span class="muted">${p.tags.length}</span></button>
          <button type="button" class="tprof-rm" data-prof-rm="${n}" aria-label="Remover o perfil ${esc(p.name)}" title="Remover perfil">${icon("x")}</button>
        </span>`;
    }).join("")
    : `<span class="muted small">Nenhum perfil ainda. Monte as tags acima e salve como perfil.</span>`;
  $("#prof-save-open").disabled = !editorTags().length;
  syncGameTags();
  if (M.on()) { phoneProfiles(box); phoneChecklist(); }
}

function openProfileSave(open) {
  $("#prof-save").classList.toggle("hidden", !open);
  $("#prof-save-open").classList.toggle("hidden", open);
  if (open) {
    const match = profiles.list.find((p) => p.tags.join(",").toLowerCase() === editorTags().join(",").toLowerCase());
    $("#prof-name").value = match ? match.name : "";
    $("#prof-name").focus();
  }
}

async function saveProfile() {
  const name = $("#prof-name").value.trim().slice(0, 40);
  const tags = editorTags();
  if (!name) { $("#prof-name").focus(); return; }
  if (!tags.length) { toast("Adicione tags antes de salvar o perfil.", true); return; }
  const exists = profiles.list.some((p) => p.name.toLowerCase() === name.toLowerCase());
  $("#prof-save-btn").disabled = true;
  try {
    await mutateProfiles((list) => {
      const i = list.findIndex((p) => p.name.toLowerCase() === name.toLowerCase());
      if (i >= 0) list[i] = { name, tags };
      else list.push({ name, tags });
    }, `perfis de tags: salvar ${name}`);
    openProfileSave(false);
    toast(exists ? `Perfil "${name}" atualizado.` : `Perfil "${name}" salvo.`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    $("#prof-save-btn").disabled = false;
  }
}

function applyProfile(n) {
  const p = profiles.list[n];
  if (!p) return;
  const before = editorTags();
  setEditorTags(parseTags(p.tags.join(",")));
  toast(`Tags do perfil "${p.name}" aplicadas.`, before.length ? { action: { label: "Desfazer", fn: () => setEditorTags(before) } } : {});
}

async function removeProfile(n) {
  const p = profiles.list[n];
  if (!p) return;
  try {
    await mutateProfiles((list) => {
      const i = list.findIndex((x) => x.name === p.name);
      if (i >= 0) list.splice(i, 1);
    }, `perfis de tags: remover ${p.name}`);
    toast(`Perfil "${p.name}" removido.`, {
      action: {
        label: "Desfazer",
        fn: () => mutateProfiles((list) => { if (!list.some((x) => x.name === p.name)) list.push(p); }, `perfis de tags: restaurar ${p.name}`)
          .catch((e) => toast(e.message, true)),
      },
    });
  } catch (e) {
    toast(e.message, true);
  }
}

// ------------------------------------------------------------------ categoria com busca
const norm = (s) => String(s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
const CAT_LIST = CATEGORIES.flatMap(([group, opts]) => opts.map(([v, l]) => {
  const m = l.match(/^(.*?)\s*(?:\((.*)\))?$/);
  return { v, name: m[1], zh: m[2] || "", group, key: norm(`${group} ${l} ${v}`) };
}));
// Palavras comuns que não aparecem no nome da categoria
const CAT_ALIASES = { jogo: "jogos", game: "jogos", culinaria: "comida receitas", cozinha: "comida receitas", musica: "musica",
  filme: "filmes", serie: "filmes", tecnologia: "tecnologia", pet: "animais", gato: "gatos", cachorro: "cachorros", futebol: "futebol" };

function recentCats() {
  try { return JSON.parse(localStorage.getItem("vitrine.recentCats") || "[]"); } catch (_) { return []; }
}

function rememberCat(tid) {
  const list = [tid, ...recentCats().filter((x) => x !== tid)].slice(0, 6);
  localStorage.setItem("vitrine.recentCats", JSON.stringify(list));
}

function renderCatPicker() {
  const q = norm($("#cat-search").value.trim());
  const cur = Number($("#ed-tid-num").value);
  let list, hint;
  if (!q) {
    const rec = recentCats().map((v) => CAT_LIST.find((c) => c.v === v)).filter(Boolean);
    const curCat = CAT_LIST.find((c) => c.v === cur);
    list = [...new Set([curCat, ...rec].filter(Boolean))];
    if (list.length < 6) list = [...list, ...CAT_LIST.filter((c) => !list.includes(c))].slice(0, 6);
    hint = "Mostrando a atual e as usadas por último. Digite para buscar entre todas.";
  } else {
    const words = q.split(/\s+/).flatMap((w) => (CAT_ALIASES[w] || w).split(" "));
    list = CAT_LIST.filter((c) => words.some((w) => c.key.includes(w)));
    hint = list.length ? `${list.length} categoria${list.length === 1 ? "" : "s"}` : "Nada encontrado. Se souber o número, digite no campo abaixo.";
  }
  $("#cat-results").innerHTML = list.map((c) =>
    `<button type="button" class="cat-opt ghost" data-tid="${c.v}" aria-pressed="${c.v === cur}"><b>${esc(c.name)}</b><span>${esc(c.group)}${c.zh ? ` · ${esc(c.zh)}` : ""} · ${c.v}</span></button>`).join("");
  $("#cat-hint").textContent = hint;
  const c = CAT_LIST.find((x) => x.v === cur);
  $("#cat-current").innerHTML = cur ? `Escolhida: <b>${esc(c ? c.name : "Outra")}</b> · ${cur}` : "Nenhuma escolhida";
}

function pickCat(tid) {
  $("#ed-tid-num").value = tid;
  $("#ed-tid").value = [...$("#ed-tid").options].some((o) => o.value === String(tid)) ? String(tid) : "custom";
  renderCatPicker();
}

// ------------------------------------------------------------------ editor
function fillCategorySelect() {
  const sel = $("#ed-tid");
  sel.innerHTML = CATEGORIES.map(([group, opts]) =>
    `<optgroup label="${esc(group)}">${opts.map(([v, l]) => `<option value="${v}">${esc(l)} — ${v}</option>`).join("")}</optgroup>`
  ).join("") + `<option value="custom">Outro (digite o número ao lado)</option>`;
}

const GAME_FULL = { WC3: "Warcraft 3", AoE2: "Age of Empires 2", AoM: "Age of Mythology", AoE3: "Age of Empires 3", AoE4: "Age of Empires 4", SC2: "StarCraft 2", BFME2: "Battle for Middle-earth 2" };
/** O jogo que está no começo do título: [nome, prefixo], ou null. */
const titleGame = () => {
  const t = $("#ed-title").value.trimStart();
  return GAME_TAG_ALL.filter(([, p]) => t.startsWith(p)).sort((a, b) => b[1].length - a[1].length)[0] || null;
};
const gameName = (g) => (g ? GAME_FULL[g[0]] || g[0] : "");

/** Marca o jogo do título e resume o que ele pôs (prefixo e tags). */
function syncGameTags() {
  const g = titleGame();
  document.querySelectorAll("#ed-game-tags [data-gtag]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.gtag === "none" ? !g : GAME_TAG_ALL[Number(b.dataset.gtag)] === g)));
  $("#ed-game-name").textContent = g ? `Jogo: ${gameName(g)}` : "Jogo: nenhum";
  $("#ed-game-sub").textContent = gameSummary(g);
  // Com a lista fechada, o botão mostra o jogo da lista que está no título
  const btn = $("#ed-game-more-btn");
  if (!btn) return;
  const on = GAME_TAG_MORE.includes(g) ? g : null;
  btn.setAttribute("aria-pressed", String(!!on));
  btn.querySelector(".gt-more-label").textContent = on ? `Outros: ${on[0]}` : `Outros jogos (${GAME_TAG_MORE.length})`;
}
function gameSummary(g) {
  if (!g) return "título sem o nome do jogo";
  const p = profiles.list[profileForTitle()];
  const mine = !!p && parseTags(p.tags.join(",")).join(",").toLowerCase() === editorTags().join(",").toLowerCase();
  return `${g[1]} no título${mine ? ` e ${p.tags.length} tags` : p ? "; tags mudadas por você" : "; sem tags salvas para ele"}`;
}

/** Escolhe o jogo: troca o prefixo do título e põe as tags salvas dele, de uma vez. */
function applyGame(key) {
  const el = $("#ed-title"), before = { title: el.value, desc: $("#ed-desc").value, tags: editorTags(), mine: state.tagsMine, prof: state.autoProf };
  const old = profiles.list.find((p) => parseTags(p.tags.join(",")).join(",").toLowerCase() === before.tags.join(",").toLowerCase());
  const g = key === "none" ? null : GAME_TAG_ALL[Number(key)], cur = titleGame();
  state.tagsMine = true; // as tags são postas aqui embaixo, não pelo preenchimento automático
  if (g !== cur) putTitle(fitTitle(toggleGamePrefix(el.value, (g || cur)[1])).title);
  const p = g && profiles.list[profileForTitle()];
  if (p) { state.autoProf = p; setEditorTags(parseTags(p.tags.join(","))); } else if (old) { state.autoProf = null; setEditorTags([]); }
  state.tagsMine = !p;
  renderAutoTags();
  syncGameTags();
  renderRows();
  phoneChecklist();
  toggleGamePanel(false);
  toast(!g ? "Tirei o jogo do título." : p ? `${gameName(g)}: título e ${p.tags.length} tags trocados.` : `${gameName(g)} no título. Ainda não há tags salvas para ele: escreva as tags e salve em Tags.`, { action: { label: "Desfazer", fn: () => {
    putTitle(before.title);
    $("#ed-desc").value = before.desc;
    setEditorTags(before.tags);
    state.tagsMine = before.mine;
    state.autoProf = before.prof;
    renderAutoTags();
    renderRows();
  } } });
}
function toggleGamePanel(open) {
  open ??= !$("#ed-game-panel").classList.contains("open");
  $("#ed-game-panel").classList.toggle("open", open);
  $("#ed-game").setAttribute("aria-expanded", String(open));
}

/** Abre ou fecha a lista com todos os outros jogos do canal. */
function toggleGameMore(open) {
  const btn = $("#ed-game-more-btn"), list = $("#ed-game-more");
  const on = open ?? list.hidden;
  list.hidden = !on;
  btn.setAttribute("aria-expanded", String(on));
  btn.lastElementChild.textContent = on ? "▴" : "▾";
}

/** Contador com barra: fica âmbar a partir de 90% do limite e vermelho no limite. */
function updateCounters() {
  syncGameTags();
  document.querySelectorAll(".counter[data-for]").forEach((c) => {
    const len = $("#" + c.dataset.for).value.length, max = Number(c.dataset.max);
    const left = max - len, ratio = len / max;
    const st = ratio >= 1 ? "full" : ratio >= 0.9 ? "warn" : "";
    c.textContent = st === "full" ? "no limite" : st ? `faltam ${left}` : `${len}/${max}`;
    c.className = `counter ${st}`;
    const m = document.querySelector(`.meter[data-for="${c.dataset.for}"]`);
    if (m) { m.className = `meter ${st}`; m.firstElementChild.style.width = `${Math.min(100, ratio * 100)}%`; }
  });
  $("#ed-tags-count").textContent = `${editorTags().length} de 12`;
}

function radio(name, value) {
  if (value === undefined) return document.querySelector(`input[name="${name}"]:checked`)?.value;
  document.querySelectorAll(`input[name="${name}"]`).forEach((r) => { r.checked = r.value === String(value); });
}

function syncEditorVisibility() {
  $("#ed-source").classList.toggle("hidden", radio("ed-copyright") !== "2");
  $("#ed-cover-file").classList.toggle("hidden", radio("ed-cover") !== "custom");
  $("#ed-zh").classList.toggle("hidden", radio("ed-cover") !== "zh");
  $("#ed-publish").classList.toggle("hidden", radio("ed-when") !== "schedule");
  const it = state.editing;
  if (!it) return;
  const preview = $("#ed-cover-preview");
  const zhPath = radio("ed-cover") === "zh" && typeof zhCoverPath === "function" ? zhCoverPath() : null;
  if (zhPath) {
    preview.src = typeof zhCoverUrl === "function" ? zhCoverUrl() : repoFileUrl(zhPath);
  } else if (radio("ed-cover") === "custom") {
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
  const dur = fmtDuration(itemDur(it));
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
/** No celular a revisão mostra uma parte por vez; no computador fica tudo numa tela só, com o resto em "Mais opções". */
function selectTab(name) {
  for (const t of TABS) $(`#tab-${t}`).hidden = M.on() && t !== name;
}

const rowBox = (k) => $(`#${$(`[data-row="${k}"]`).getAttribute("aria-controls")}`);
/** Abre ou fecha uma linha de "Mais opções" (Descrição, Categoria, Thumb, Publicação, Avançado). */
function toggleRow(k, open) {
  const b = $(`[data-row="${k}"]`), box = rowBox(k);
  open ??= !box.classList.contains("open");
  box.classList.toggle("open", open);
  b.setAttribute("aria-expanded", String(open));
}

/** Resumo de cada linha fechada: dá para conferir sem abrir. */
function renderRows() {
  const it = state.editing;
  if (!it || M.on()) return;
  const desc = $("#ed-desc").value.trim(), tid = Number($("#ed-tid-num").value), cat = CAT_LIST.find((c) => c.v === tid);
  const cover = radio("ed-cover"), when = radio("ed-when") === "schedule", at = $("#ed-publish").value;
  const adv = [$("#ed-tid2").value && `tid_v2 ${$("#ed-tid2").value}`, $("#ed-dynamic").value.trim() && "com dynamic", $("#ed-noreprint").checked && "sem repost",
    $("#ed-closereply").checked && "sem comentários", $("#ed-closedanmu").checked && "sem danmaku"].filter(Boolean);
  const vals = {
    desc: !desc ? "Vazia" : desc === $("#ed-title").value.trim() ? "Igual ao título" : desc.replace(/\s+/g, " "),
    cat: cat ? cat.name : tid ? `Número ${tid}` : "Falta escolher",
    thumb: cover === "zh" ? "Traduzida para chinês" : cover === "custom" ? (state.coverFile || String(it.cover || "").startsWith("queue/") ? "Outra imagem" : "Falta escolher a imagem") : "Original do YouTube",
    pub: `${radio("ed-copyright") === "2" ? "Repost" : "Original"} · ${when ? (at ? fmtAhead(new Date(at).toISOString()) : "falta a data") : "assim que enviar"}${$("#ed-pf-facebook").checked ? " · Facebook" : ""}`,
    adv: adv.join(" · ") || "Nada marcado",
  };
  for (const [k, v] of Object.entries(vals)) $(`#row-${k}`).textContent = v;
}

// ------------------------------------------------------------------ título encurtado e tags do jogo
/** Título inteiro do vídeo (do YouTube), com o prefixo do jogo no formato chinês. */
const fullTitle = (it) => gamePrefix(it.yt?.title || it.full_title || oembedTitles.get(youtubeId(it.url)) || "");

/** O título guardado é só o original cortado nas 80 letras? Então troca pelo encurtado, que não perde o J1/J2/J3. */
function betterTitle(it, title) {
  const full = fullTitle(it);
  if (it.status === "done" || full.length <= TITLE_MAX) return title;
  const raw = it.yt?.title || it.full_title || oembedTitles.get(youtubeId(it.url));
  const cuts = [full.slice(0, 80), gamePrefix(raw.slice(0, 80))].map((t) => t.trim());
  return !title || cuts.includes(title.trim()) ? fitTitle(full).title : title;
}

/** "Tirei “…” para caber" e as outras formas de encurtar. */
function renderFit() {
  const it = state.editing, box = $("#ed-fit");
  const full = it && it.status !== "done" ? fullTitle(it) : "";
  const opts = titleOptions(full);
  box.classList.toggle("hidden", !opts.length);
  if (!opts.length) { box.innerHTML = ""; return; }
  const cur = $("#ed-title").value.trim();
  const auto = fitTitle(full), no = full.match(MATCH_NO)?.[0];
  const lost = no && matchNo(cur) === null;
  const msg = lost ? `O ${no} ficou de fora.` : cur === auto.title ? `Tirei “${auto.cut}” para caber em 80 letras.${no ? ` O ${no} ficou.` : ""}` : `O título original tem ${full.length} letras; o limite é 80.`;
  box.innerHTML = `<p class="small${lost ? " warn" : ""}">${icon(lost ? "alert" : "check")}${esc(msg)}</p><div class="row wrap">${opts.map(([k, label, t]) =>
    `<button type="button" class="ghost small game-tag" data-fit="${k}" aria-pressed="${t === cur}" title="${esc(t)}">${label}</button>`).join("")}</div>`;
}

/** Troca o título como se tivesse sido digitado (a descrição igual acompanha). */
function putTitle(t) {
  const el = $("#ed-title");
  state.titleBefore = el.value;
  el.value = t;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Preenche as tags com o perfil do jogo do título, se você ainda não mexeu nelas. */
function autoTags() {
  const it = state.editing;
  if (!it || it.status === "done" || !profiles.loaded || state.tagsMine) return;
  const p = profiles.list[profileForTitle()];
  const cur = editorTags().join(",").toLowerCase();
  if (cur && !(state.autoProf && cur === parseTags(state.autoProf.tags.join(",")).join(",").toLowerCase())) return;
  if (!p || p === state.autoProf) return;
  const clean = !editorDirty();
  state.autoProf = p;
  setEditorTags(parseTags(p.tags.join(",")));
  if (clean && state.edSnap != null) state.edSnap = editorSnapshot(); // preenchimento automático não conta como alteração
  renderAutoTags();
}
function renderAutoTags() {
  const p = state.autoProf, el = $("#ed-autotags");
  const on = !!p && editorTags().join(",").toLowerCase() === parseTags(p.tags.join(",")).join(",").toLowerCase();
  el.classList.toggle("hidden", !on);
  el.innerHTML = on ? `${icon("check")}Perfil <b>${esc(p.name)}</b>, pelo jogo do título. <button type="button" class="link-btn small" id="ed-tags-clear">Limpar</button>` : "";
}

function renderTwin() {
  if (state.editing) $("#ed-twin").innerHTML = twinHtml(state.editing);
}

function openEditor(id, fresh = false) {
  const it = state.queue.items.find((x) => x.id === id);
  if (!it) return;
  state.editing = it;
  state.coverFile = null;
  state.coverReading = null;
  $("#ed-heading").textContent = it.status === "new" ? "Editar (ainda buscando dados do YouTube)"
    : it.status === "waiting" ? "Revisar e subir para a Bilibili" : "Editar";
  const bvAlready = onBili(it);
  if (bvAlready && !bili.byBv.has(bvAlready)) toast(`Atenção: este vídeo já está na sua conta da Bilibili (${bvAlready}). Se aprovar, sobe de novo.`, true);
  renderTwin();
  $("#ed-url").textContent = it.url;
  $("#ed-url").href = it.url;
  // Antes de subir, o prefixo do jogo já vem no formato chinês (【魔兽争霸3】...); dá para mudar à mão
  const autoTitle = (t) => (it.status === "done" ? t : gamePrefix(t));
  $("#ed-title").value = betterTitle(it, autoTitle(it.title || ""));
  $("#ed-desc").value = it.desc && it.desc !== it.title ? autoTitle(it.desc) : it.desc ? $("#ed-title").value : ""; // a descrição começa igual ao título
  // Na lista de espera ainda não há dados do YouTube: preenche título e descrição com o título do vídeo (o padrão)
  const vid = youtubeId(it.url);
  // Título guardado já cortado (vídeos de antes): busca o inteiro para encurtar sem perder o J1/J2/J3
  if (it.status === "waiting" && !it.yt?.title && !it.full_title && (!it.title || it.title.length >= 78) && vid) {
    fetchYtTitle(vid).then((info) => {
      if (!info || state.editing !== it) return;
      const before = $("#ed-title").value, t = betterTitle(it, before) || fitTitle(autoTitle(info.title)).title;
      $("#ed-title").value = t;
      if (!$("#ed-desc").value || $("#ed-desc").value === before) $("#ed-desc").value = t;
      renderFit();
      renderTwin();
      autoTags();
      updateCounters();
      updatePreview();
      state.edSnap = editorSnapshot(); // preenchimento automático não conta como alteração
      growTitle();
      phoneChecklist();
    });
  }
  $("#ed-desc-yt").classList.toggle("hidden", !it.yt?.description);
  $("#ed-tags").value = (it.tags || []).join(", ");
  $("#ed-tag-new").value = "";
  renderTagPills();
  openProfileSave(false);
  renderProfiles();
  state.autoProf = null;
  state.tagsMine = false;
  $("#ed-profs").open = M.on(); // no celular os perfis já aparecem abertos na tela Tags
  if (!profiles.loaded) loadProfiles().then(() => { renderProfiles(); if (state.editing === it) autoTags(); }).catch(() => { profiles.loaded = true; renderProfiles(); });
  const tid = Number(it.tid || 171);
  const known = CATEGORIES.some(([, opts]) => opts.some(([v]) => v === tid));
  $("#ed-tid").value = known ? String(tid) : "custom";
  $("#ed-tid-num").value = tid;
  $("#cat-search").value = "";
  renderCatPicker();
  $("#ed-tid2").value = it.tid_v2 || "";
  $("#ed-dynamic").value = it.dynamic || "";
  $("#ed-noreprint").checked = !!it.no_reprint;
  $("#ed-closereply").checked = !!it.close_reply;
  $("#ed-closedanmu").checked = !!it.close_danmu;
  radio("ed-copyright", it.copyright || 1);
  $("#ed-source").value = it.source || "";
  radio("ed-cover", String(it.cover || "").startsWith("thumbs/out/") ? "zh" : it.cover && it.cover !== "youtube" ? "custom" : "youtube");
  if (typeof zhOnOpen === "function") zhOnOpen(it);
  if (typeof tzhOnOpen === "function") tzhOnOpen(it);
  $("#ed-cover-file").value = "";
  // Lista de espera não tem horário marcado: começa "publicar na hora" (dá para agendar aqui se quiser)
  const pubAt = it.status === "waiting" ? null : it.publish_at;
  radio("ed-when", pubAt ? "schedule" : "now");
  $("#ed-publish").value = toLocalInput(pubAt);
  {
    // Página do Facebook: já marcada se o vídeo já tem envio; senão segue a última escolha (só antes de subir)
    const t = it.targets?.facebook;
    const box = $("#ed-pf-facebook");
    box.checked = t ? true : it.status !== "done" && localStorage.getItem("vitrine.facebook") === "1";
    box.disabled = t?.status === "done" || t?.status === "uploading";
    $("#ed-pf-facebook-st").textContent = t?.status === "done" ? "(já publicado)" : t?.status === "uploading" ? "(enviando agora)" : "";
  }
  $("#ed-error").classList.add("hidden");
  document.querySelectorAll("#editor [data-row]").forEach((b) => { b.classList.remove("has-error"); toggleRow(b.dataset.row, false); });
  toggleGamePanel(false);
  $(".ed-menu").open = false;
  selectTab("texto");
  $("#ed-approve").textContent = it.status === "ready" ? "Salvar (continua aprovado)"
    : it.status === "done" ? "Salvar" : it.status === "waiting" ? "Aprovar e começar" : "Salvar e aprovar envio";
  // Vídeo já na Bilibili: salvar não reenvia (para isso existe "Enviar de novo"); só manda às plataformas novas
  $("#ed-save").classList.toggle("hidden", it.status === "done");
  updateCounters();
  syncEditorVisibility();
  state.edDone = false;
  if (!$("#editor").open) {
    state.edNav = state.edList || visibleIds(); // ordem da lista (ou dos selecionados) no momento em que o editor abriu
    state.edList = null;
    $("#editor").showModal();
    $("#ed-heading").focus({ preventScroll: true }); // senão o foco cai no botão de trocar a capa
  }
  renderEditorNav();
  autoTags();
  renderAutoTags();
  renderFit();
  renderRows();
  state.edSnap = editorSnapshot();
  if (M.on()) {
    if (!fresh) restoreDraft(it);
    phoneSec("");
  }
  growTitle();
  // Marca o vídeo na fila (visível ao lado do editor no notebook)
  document.querySelectorAll("#queue .item.editing").forEach((el) => el.classList.remove("editing"));
  const el = document.querySelector(`#queue .item[data-id="${CSS.escape(it.id)}"]`);
  if (el) {
    el.classList.add("editing");
    el.scrollIntoView({ block: "nearest", behavior: reduceMotion() ? "auto" : "smooth" });
  }
}

// ------------------------------------------------------------------ editor: anterior e próximo
/** Valores atuais do formulário, para saber se há alterações não salvas. */
function editorSnapshot() {
  const vals = [...document.querySelectorAll("#ed-form input, #ed-form textarea, #ed-form select")]
    .filter((el) => el.type !== "file" && el.id !== "prof-name" && el.id !== "cat-search" && el.id !== "ed-tag-new"
      && !["ed-tzh-hint", "ed-tzh-answer", "ed-tzh-prompt", "ed-zh-answer", "ed-zh-prompt"].includes(el.id))
    .map((el) => (el.type === "checkbox" || el.type === "radio" ? el.checked : el.value));
  return JSON.stringify([vals, !!state.coverFile]);
}
const editorDirty = () => state.edSnap != null && editorSnapshot() !== state.edSnap;

/** Vídeo vizinho na ordem da lista (pula os que estão subindo agora, que não dá para editar). */
function edNeighbor(dir) {
  const ids = state.edNav || [];
  let i = ids.indexOf(state.editing?.id);
  if (i < 0) return null;
  for (i += dir; i >= 0 && i < ids.length; i += dir) {
    const it = state.queue.items.find((x) => x.id === ids[i]);
    if (it && it.status !== "uploading") return it.id;
  }
  return null;
}

function renderEditorNav() {
  const ids = (state.edNav || []).filter((id) => state.queue.items.some((x) => x.id === id));
  const pos = ids.indexOf(state.editing?.id);
  const prev = edNeighbor(-1), next = edNeighbor(1);
  const show = pos >= 0 && ids.length > 1;
  $("#ed-pos").textContent = show ? `${pos + 1} de ${ids.length}` : "";
  $("#ed-prev").classList.toggle("hidden", !show);
  $("#ed-next").classList.toggle("hidden", !show);
  $("#ed-prev").disabled = !prev;
  $("#ed-next").disabled = !next;
  const st = state.editing?.status;
  const withNext = !!next && st !== "done";
  const b = $("#ed-approve-next");
  b.classList.toggle("hidden", !withNext);
  b.firstChild.textContent = st === "ready" ? "Salvar e ir para o próximo" : "Aprovar e ir para o próximo";
  if (withNext && st !== "ready") $("#ed-approve").textContent = "Só aprovar";
  $("#ed-keys").textContent = st === "done" ? "Ctrl+Enter salva" : `Ctrl+Enter ${st === "ready" ? "salva" : "aprova"}${withNext ? " e abre o próximo" : ""}`;
  // Com "ir para o próximo" à mostra, o botão de aprovar simples fica secundário
  $("#ed-approve").classList.toggle("primary", !withNext);
  $("#ed-approve").classList.toggle("ghost", withNext);
}

function editorGo(dir) {
  const id = edNeighbor(dir);
  if (!id) return;
  if (M.on()) { if (editorDirty()) keepDraft(state.editing); } // no celular as mudanças ficam guardadas
  else if (editorDirty() && !confirm("Este vídeo tem alterações não salvas. Descartar e ir para o outro?")) return;
  openEditor(id);
}

/** Mostra o erro no editor; se o campo está em outra aba, abre essa aba e foca o campo. */
function editorError(msg, tab, field) {
  const el = $("#ed-error");
  el.textContent = msg;
  el.classList.remove("hidden");
  if (M.on()) {
    const sec = field && $(field)?.closest("[data-sec]")?.dataset.sec;
    if (sec) phoneSec(sec);
    el.scrollIntoView({ block: "center" });
  }
  if (tab) {
    const box = !M.on() && field && $(field)?.closest("[data-box]");
    const row = box && $(`[aria-controls="${box.id}"]`);
    if (row) { row.classList.add("has-error"); toggleRow(row.dataset.row, true); }
    if (field) $(field)?.focus();
  }
}

/**
 * Lê a thumb para a memória assim que ela é escolhida. No Android o acesso ao arquivo pode acabar
 * antes de aprovar (NotReadableError), então o arquivo original não pode ser guardado para depois.
 */
async function pickCover(file) {
  const input = $("#ed-cover-file");
  const reading = file ? {} : null; // identifica esta escolha: outra imagem ou outro vídeo a cancela
  state.coverFile = null;
  state.coverReading = reading;
  $("#ed-error").classList.add("hidden");
  $('[data-row="thumb"]').classList.remove("has-error");
  syncEditorVisibility();
  if (!file) return false;
  let error = null;
  if (file.size > 20 * 1024 * 1024) error = "Imagem muito grande (máx. 20 MB).";
  else {
    try {
      const copy = new File([await file.arrayBuffer()], file.name || "capa.png", { type: file.type });
      if (state.coverReading !== reading) return false;
      state.coverFile = copy;
    } catch (_) {
      if (state.coverReading !== reading) return false;
      error = "O aparelho não deixou abrir essa imagem. Escolha de novo; se ela estiver na nuvem (Google Fotos, Drive), baixe a imagem antes.";
    }
  }
  state.coverReading = null;
  if (error) {
    input.value = ""; // permite escolher o mesmo arquivo outra vez
    editorError(error, "thumb", "#ed-cover-file");
  }
  syncEditorVisibility();
  return !error;
}

/** Capa nova colada, arrastada ou escolhida tocando na prévia; com Desfazer. */
async function swapCover(file) {
  const it = state.editing;
  if (!it || !file) return;
  if (!/^image\/(png|jpe?g|webp)$/.test(file.type)) { toast("Use uma imagem JPG, PNG ou WebP.", true); return; }
  const before = { mode: radio("ed-cover"), file: state.coverFile };
  const after = () => { syncEditorVisibility(); renderRows(); phoneChecklist(); };
  radio("ed-cover", "custom");
  const ok = await pickCover(file);
  if (state.editing !== it) return;
  if (!ok) { radio("ed-cover", before.mode); state.coverFile = before.file; after(); return; }
  after();
  toast("Capa trocada.", { action: { label: "Desfazer", fn: () => {
    if (state.editing !== it) { toast("A revisão desse vídeo já foi fechada.", true); return; }
    radio("ed-cover", before.mode);
    state.coverFile = before.file;
    after();
  } } });
}

function initCoverSwap() {
  const dlg = $("#editor"), box = $("#ed-cover-drop");
  const image = (dt) => [...(dt?.files || [])].find((f) => f.type.startsWith("image/"));
  const input = document.createElement("input");
  Object.assign(input, { type: "file", accept: "image/jpeg,image/png,image/webp" });
  input.onchange = () => { swapCover(input.files[0]); input.value = ""; };
  box.addEventListener("click", () => input.click());
  document.addEventListener("paste", (e) => {
    const f = dlg.open && image(e.clipboardData);
    if (f) { e.preventDefault(); swapCover(f); }
  });
  // Soltar em qualquer ponto da revisão vale: errar o alvo abriria a imagem no lugar do site
  dlg.addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) { e.preventDefault(); box.classList.add("over"); } });
  dlg.addEventListener("dragleave", (e) => { if (!dlg.contains(e.relatedTarget)) box.classList.remove("over"); });
  dlg.addEventListener("drop", (e) => {
    box.classList.remove("over");
    if (!e.dataTransfer.files.length) return;
    e.preventDefault();
    const f = image(e.dataTransfer);
    if (f) swapCover(f); else toast("Solte um arquivo de imagem.", true);
  });
}

async function saveEditor(approve, goNext = false) {
  const it = state.editing;
  const nextId = goNext ? edNeighbor(1) : null;
  const title = $("#ed-title").value.trim();
  commitTagInput();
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
    if (!tid) return editorError("Escolha a categoria.", "texto", "#cat-search");
  }
  const coverMode = radio("ed-cover");
  if (coverMode === "custom" && state.coverReading) return editorError("A imagem da thumb ainda está abrindo. Espere um instante e tente de novo.");
  if (coverMode === "custom" && !state.coverFile && (!it.cover || it.cover === "youtube")) {
    return editorError("Escolha a imagem da thumb ou marque a original do YouTube.", "thumb", "#ed-cover-file");
  }

  const zhPath = coverMode === "zh" && typeof zhCoverPath === "function" ? zhCoverPath() : null;
  if (coverMode === "zh" && !zhPath) {
    return editorError("A thumb em chinês ainda não está pronta. Clique em Traduzir para chinês e espere, ou escolha outra opção.", "thumb", "#ed-zh-go");
  }

  const file = coverMode === "custom" ? state.coverFile : null;
  const fields = {
    title, desc: $("#ed-desc").value, tags, tid,
    tid_v2: Number($("#ed-tid2").value) || null,
    dynamic: $("#ed-dynamic").value.trim(),
    no_reprint: $("#ed-noreprint").checked,
    close_reply: $("#ed-closereply").checked,
    close_danmu: $("#ed-closedanmu").checked,
    copyright: Number(radio("ed-copyright") || 1),
    source: $("#ed-source").value.trim(),
    cover: coverMode === "youtube" ? "youtube" : coverMode === "zh" ? zhPath : it.cover, // a imagem nova entra depois de enviada
    publish_at: publishAt, updated_at: new Date().toISOString(),
  };
  const wantFb = $("#ed-pf-facebook").checked;
  const newFb = wantFb && (!it.targets?.facebook || it.targets.facebook.status === "error");
  if (it.status !== "done") localStorage.setItem("vitrine.facebook", wantFb ? "1" : "0");
  const onBiliNow = approve && !!onBili(it);
  const was = it.status;
  // Vale na tela agora e a gravação vai por trás: o próximo vídeo abre no clique
  saveNow((q) => {
    const cur = q.items.find((x) => x.id === it.id);
    if (!cur) throw new Error("Esse item foi removido.");
    if (cur.status === "uploading") throw new Error("Esse vídeo já está sendo enviado; não dá mais para editar.");
    Object.assign(cur, fields);
    // Página do Facebook: marca como pendente, ou tira se ainda não foi
    const tg = { ...(cur.targets || {}) };
    const fb = tg.facebook;
    if (wantFb && (!fb || fb.status === "error")) tg.facebook = { status: "pending" };
    else if (!wantFb && fb && !["done", "uploading"].includes(fb.status)) delete tg.facebook;
    if (Object.keys(tg).length) cur.targets = tg; else delete cur.targets;
    if (approve) {
      if (onBiliNow) cur.force_reupload = true; // você viu o aviso de que já está na Bilibili e aprovou mesmo assim
      else if (cur.dup_bvid) cur.dup_bvid = null; // era outra partida da mesma série
      if (cur.status === "new") cur.auto_approve = true; // aprova assim que os dados chegarem
      // Da lista de espera: começa agora (busca os dados, baixa e sobe sozinho)
      else if (cur.status === "waiting") Object.assign(cur, { status: "new", auto_approve: true, error: null, step: null });
      else if (["draft", "error"].includes(cur.status)) Object.assign(cur, { status: "ready", error: null, step: null });
    }
  }, `fila: editar ${it.id}`, {
    name: title || it.url,
    run: approve || newFb || !["waiting", "draft"].includes(was),
    prepare: file && (async () => { fields.cover = await uploadCover(it.id, file); }),
  });
  rememberCat(tid);
  dropDraft(it.id);
  state.edDone = true; // salvo: fechar agora não é abandonar mudanças
  if (nextId && state.queue.items.some((x) => x.id === nextId)) openEditor(nextId);
  else $("#editor").close();
  const f = approve && !publishAt && forecast().get(it.id);
  toast(was === "done"
    ? (newFb ? "Salvo. O vídeo vai para a Página do Facebook em instantes." : "Salvo.")
    : approve ? `Aprovado. ${f ? `Pronto na Bilibili por volta das ${hhmm(f.at)}${f.pos > 1 ? ` (${f.pos}º da fila)` : ""}.` : "O envio começa em instantes (ou no horário agendado)."}` : "Salvo.");
}

/** Some da tela na hora e só é gravado depois de alguns segundos, com "Desfazer". */
function deleteItem() {
  const it = state.editing;
  if (!it) return;
  const cur = state.queue.items.find((x) => x.id === it.id);
  if (cur?.status === "uploading") return editorError("Esse vídeo está sendo enviado agora; espere terminar para excluir.");
  state.edDone = true;
  dropDraft(it.id);
  $("#editor").close();
  removeLater([it.id], "Vídeo excluído da fila.");
}

// ------------------------------------------------------------------ saúde das conexões
const TOKEN_DAYS = 366; // o link de criar o token pede validade de 366 dias
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const longDate = (d) => d.toLocaleDateString("pt-BR", { day: "numeric", month: "short", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" }).replace(".", "");
const newestBy = (list, field) => list.filter((x) => x[field]).sort((a, b) => String(b[field]).localeCompare(String(a[field])))[0] || null;
const YT_BLOCK = /O YouTube bloqueou|Sign in to confirm|not a bot|HTTP Error 429|Too Many Requests/i;

/** Cada conexão com nível ok / warn / bad / info, a frase e as ações. */
function healthRows() {
  const rows = [];
  const items = state.queue.items || [];
  // Token do GitHub
  {
    const exp = localStorage.getItem("vitrine.tokenExpires");
    const guess = localStorage.getItem("vitrine.tokenExpiresGuess") === "1";
    const renew = `<a class="btn ${state.tokenBad ? "primary" : "ghost"}" href="${esc($("#cfg-token-link").href)}" target="_blank" rel="noopener">Renovar</a>`;
    const note = `<button type="button" class="ghost" data-health="date">${exp ? "Mudar a data" : "Anotar a data"}</button>`;
    let r;
    if (state.tokenBad) r = { lvl: "bad", text: "O GitHub recusou o token: ele venceu ou foi apagado. Crie outro e cole no passo 3.", act: renew };
    else if (exp) {
      const d = new Date(`${exp}T23:59:59`);
      const days = Math.ceil((d - Date.now()) / 86400000);
      const when = days < 0 ? `venceu em ${longDate(d)}` : days === 0 ? "vence hoje" : `vence em ${days} dia${days === 1 ? "" : "s"} (${longDate(d)})`;
      r = { lvl: days <= 0 ? "bad" : days <= 14 ? "warn" : "ok",
        text: `${days > 0 ? "Funciona · " : ""}${when}${guess ? ". Data estimada: tokens criados pelo link daqui valem 1 ano" : ""}`,
        act: (days <= 14 ? renew : "") + note };
    } else {
      r = { lvl: "info", text: "Funciona. A validade não foi anotada: veja no GitHub quando ele vence e anote aqui para ser avisado antes.",
        act: `<a class="btn ghost" href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener">Ver no GitHub</a>${note}` };
    }
    r.name = "Token do GitHub";
    r.extra = `<label class="hdate hidden" id="tok-exp-wrap">Vence em <input type="date" id="tok-exp" value="${esc(exp || "")}"></label>`;
    rows.push(r);
  }
  const secrets = `<a class="btn ghost" href="https://github.com/${esc(state.repo)}/settings/secrets/actions" target="_blank" rel="noopener">Abrir os secrets</a>`;
  // Login da Bilibili: o último envio deu certo, ou falhou por login?
  if (!BILI_OFF) {
    const lastUp = newestBy(items, "uploaded_at");
    const loginErr = items.filter((i) => i.status === "error" && /login da Bilibili/i.test(friendlyError(i.error).title))
      .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")))[0];
    if (loginErr && (!lastUp || String(loginErr.updated_at || "") > String(lastUp.uploaded_at))) {
      rows.push({ name: "Login da Bilibili", lvl: "bad", text: `${friendlyError(loginErr.error).title} ${fmtAgo(loginErr.updated_at)}. Atualize o cookie nos secrets e tente de novo.`, act: secrets });
    } else if (lastUp) rows.push({ name: "Login da Bilibili", lvl: "ok", text: `Último envio deu certo ${fmtAgo(lastUp.uploaded_at)}` });
    else rows.push({ name: "Login da Bilibili", lvl: "info", text: "Ainda não houve envio para conferir." });
  }
  // Download do YouTube (cookies): bloqueio mais recente que o último download que deu certo?
  {
    const okAt = [newestBy(items, "uploaded_at")?.uploaded_at, newestBy(state.shorts || [], "analyzed_at")?.analyzed_at].filter(Boolean).sort().at(-1);
    const blocks = [...items, ...(state.shorts || [])].filter((x) => YT_BLOCK.test(`${x.error || ""} ${x.step || ""}`) || x.yt_blocks > 0)
      .map((x) => x.updated_at || x.created_at).filter(Boolean).sort();
    const blockAt = blocks.at(-1);
    if (blockAt && (!okAt || blockAt > okAt)) {
      rows.push({ name: "Download do YouTube", lvl: "warn", text: `O YouTube recusou o download ${fmtAgo(blockAt)}. Costuma passar sozinho; se repetir, renove o secret YOUTUBE_COOKIES.`, act: secrets });
    } else if (okAt) rows.push({ name: "Download do YouTube", lvl: "ok", text: `Download aceito ${fmtAgo(okAt)}` });
    else rows.push({ name: "Download do YouTube", lvl: "info", text: "Ainda não houve download para conferir." });
  }
  // Arquivos da fila: o GitHub só devolve o conteúdo direto até 1 MB; acima disso cada leitura fica mais lenta
  {
    const kb = Math.round(Math.max(state.sizes?.fila || 0, state.sizes?.enviados || 0) / 1024);
    if (kb > 5000) rows.push({ name: "Tamanho da fila", lvl: "warn", text: `Um dos arquivos da fila já tem ${(kb / 1024).toFixed(1).replace(".", ",")} MB e o site vai ficando lento. Tire da lista os enviados mais antigos.` });
  }
  // Execuções automáticas
  {
    const run = (state.runs || [])[0];
    const link = run ? `<a class="btn ghost" href="${esc(run.html_url)}" target="_blank" rel="noopener">${run.conclusion === "failure" ? "Ver o erro" : "Abrir"}</a>` : "";
    if (!run) rows.push({ name: "Execuções automáticas", lvl: "info", text: "Nenhuma execução encontrada (ou o token não lê o Actions)." });
    else if (run.status !== "completed") rows.push({ name: "Execuções automáticas", lvl: "ok", text: `Rodando agora · começou ${fmtAgo(run.created_at)}`, act: link });
    else if (["success", "skipped"].includes(run.conclusion)) rows.push({ name: "Execuções automáticas", lvl: "ok", text: `A última, ${fmtAgo(run.updated_at || run.created_at)}, deu certo` });
    else if (run.conclusion === "cancelled") rows.push({ name: "Execuções automáticas", lvl: "info", text: `A última, ${fmtAgo(run.updated_at || run.created_at)}, foi cancelada`, act: link });
    else rows.push({ name: "Execuções automáticas", lvl: "bad", text: `A última, ${fmtAgo(run.updated_at || run.created_at)}, terminou com erro`, act: link });
  }
  return rows;
}

function renderHealth() {
  const wrap = $("#health-wrap");
  if (!state.token || !state.repo || !state.loadedOnce) { wrap.classList.add("hidden"); return; }
  const rows = healthRows();
  const open = !$("#tok-exp-wrap")?.classList.contains("hidden") && !!$("#tok-exp-wrap");
  wrap.classList.remove("hidden");
  $("#health").innerHTML = rows.map((r) => `<div class="hrow ${r.lvl}">
      <span class="hdot" aria-hidden="true"></span>
      <div><b>${esc(r.name)}</b><span class="sr-only"> · ${{ ok: "funcionando", warn: "pede atenção", bad: "com problema", info: "sem dados" }[r.lvl]}</span>
        <p class="muted small">${esc(r.text)}</p>${r.extra || ""}</div>
      <div class="hact">${r.act || ""}</div></div>`).join("");
  if (open) $("#tok-exp-wrap").classList.remove("hidden");
  const level = rows.some((r) => r.lvl === "bad") ? "bad" : rows.some((r) => r.lvl === "warn") ? "warn" : "ok";
  markHealth(level);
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

/** Com a Fila pausada não há o que mostrar atrás da Configuração: fechar leva aos Cortes. */
function leaveSettings() { if (BILI_OFF && state.token) M.go("shorts.html"); }

function showSettings(show) {
  if (!show && BILI_OFF) { leaveSettings(); return; }
  $("#settings").classList.toggle("hidden", !show);
  $("#btn-settings").setAttribute("aria-expanded", String(show));
  state.cfgOff?.();
  state.cfgOff = show && state.token ? M.layer(() => showSettings(false)) : null;
  $("#cfg-repo").value = state.repo || guessRepo();
  $("#cfg-token").value = state.token;
  $("#cfg-status").classList.add("hidden");
  updateTokenLink();
  renderHealth();
  if (show) $("#settings").scrollIntoView({ block: M.on() ? "start" : "nearest" });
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
    if (token !== prev.token) {
      // Token novo: anota a validade estimada (o link daqui cria tokens de 1 ano); dá para corrigir em Conexões
      localStorage.setItem("vitrine.tokenExpires", isoDay(new Date(Date.now() + TOKEN_DAYS * 86400000)));
      localStorage.setItem("vitrine.tokenExpiresGuess", "1");
    }
    state.tokenBad = false;
    const n = state.queue.items.length;
    cfgStatus(true, `Conectado a ${repo}${BILI_OFF ? "" : ` · fila com ${n} vídeo${n === 1 ? "" : "s"}`}.`);
    showApp();
    refresh();
    setTimeout(() => { if ($("#cfg-status").classList.contains("ok")) { $("#settings").classList.add("hidden"); leaveSettings(); } }, 2500);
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
  $("#stats").classList.toggle("hidden", !ok);
  $("#fab-add").classList.toggle("hidden", !ok);
  if (!ok) $("#catalog").classList.add("hidden");
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  if (!ok) showSettings(true);
}

// ------------------------------------------------------------------ init
/** Executa a ação de um botão do vídeo (no card ou no painel ⋯ do celular). */
function itemAction(id, act, btn) {
  const it = state.queue.items.find((x) => x.id === id);
  if (!it) return;
  switch (act) {
    case "edit": openEditor(id); break;
    case "row": state.openRow = state.openRow === id ? null : id; render(); break;
    case "approve":
      if (!it.title) { openEditor(id); toast("Preencha o título antes de upar."); break; }
      setStatusLater(id, "ready", dupOf(it) ? { force_reupload: true } : { dup_bvid: null }, "Aprovado. Sobe para a Bilibili em instantes (ou no horário agendado)."); break;
    case "unapprove": setStatusLater(id, "draft", {}, "Voltou para rascunho."); break;
    case "start": openEditor(id); break; // revisa as informações e aprova; só então começa
    case "unwait": removeWaiting(id); break;
    case "dismiss": dismissAttention(id, "Aviso dispensado. Volta só se aparecer outro problema."); break;
    case "remove": {
      const sent = it.status === "done";
      if (!confirm(`Remover "${it.title || it.yt?.title || it.url}" da lista?\n\n${sent ? "O vídeo continua publicado na Bilibili: só sai da lista do site." : "Ele sai da fila e não vai ser enviado."}`)) break;
      removeLater([id], sent ? "Removido da lista. Na Bilibili nada mudou." : "Removido da fila.");
      break;
    }
    case "mark-sent": markSent(id); break;
    case "autoup":
    case "noautoup": {
      const on = act === "autoup";
      if (!on) {
        later((q) => { const cur = q.items.find((x) => x.id === id); if (cur) cur.auto_approve = false; },
          `fila: ${id} envio automático off`, "Envio automático cancelado. Fica como rascunho quando os dados chegarem.", { run: false });
        break;
      }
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
    case "retry": setStatusLater(id, it.failed_status || (it.yt ? "ready" : "new"), {}, "Vai tentar de novo na próxima execução."); break;
    case "facebook":
      mutateQueue((q) => {
        const cur = q.items.find((x) => x.id === id);
        if (cur && !cur.targets?.facebook) cur.targets = { ...(cur.targets || {}), facebook: { status: "pending" } };
      }, `fila: ${id} -> Facebook`)
        .then(() => toast("O vídeo vai para a Página do Facebook em instantes."))
        .catch((e) => toast(e.message, true));
      break;
    case "reupload": setStatusLater(id, "draft", { bvid: null, uploaded_at: null, force_reupload: true }, "Voltou para rascunho. Revise e clique em Upar para enviar de novo."); break;
    case "recheck-review":
      mutateQueue((q) => {
        const cur = q.items.find((x) => x.id === id);
        if (cur) cur.review = { ...(cur.review || {}), recheck: true };
      }, `fila: ${id} conferir análise da Bilibili`)
        .then(() => toast("Vou conferir na Bilibili. O resultado aparece em 1 a 2 minutos."))
        .catch((e) => toast(e.message, true));
      break;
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
}

function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || guessRepo();
  state.token = localStorage.getItem("yt2bili.token") || "";
  fillCategorySelect();
  showApp();

  $("#btn-settings").onclick = () => showSettings($("#settings").classList.contains("hidden"));
  $("#cfg-save").onclick = testAndSave;
  $("#cfg-repo").addEventListener("input", updateTokenLink);
  $("#cfg-close").onclick = () => showSettings(false);
  // Conexões: anotar a data de validade do token
  $("#health").addEventListener("click", (e) => {
    if (!e.target.closest("[data-health=date]")) return;
    $("#tok-exp-wrap").classList.toggle("hidden");
    if (!$("#tok-exp-wrap").classList.contains("hidden")) $("#tok-exp").focus();
  });
  $("#health").addEventListener("change", (e) => {
    if (e.target.id !== "tok-exp") return;
    if (e.target.value) localStorage.setItem("vitrine.tokenExpires", e.target.value);
    else localStorage.removeItem("vitrine.tokenExpires");
    localStorage.removeItem("vitrine.tokenExpiresGuess");
    $("#tok-exp-wrap").classList.add("hidden");
    renderHealth();
  });
  if (location.hash === "#configurar") showSettings(true);
  $("#cfg-logout").onclick = () => {
    localStorage.removeItem("yt2bili.token");
    localStorage.removeItem("vitrine.tokenExpires");
    localStorage.removeItem("vitrine.tokenExpiresGuess");
    cacheClear();
    markHealth("ok");
    state.token = "";
    showSettings(true);
    showApp();
    toast("Token apagado deste navegador.");
  };
  $("#add-btn").onclick = addUrls;
  $("#add-review").onclick = reviewUrls;
  initPhoneSections();
  initPhoneQueue();
  initPhoneEditor();
  initCatalog();
  initRecent();
  initSuggest();
  initYtShorts();
  restorePlace();
  initList();
  $("#btn-refresh").onclick = refresh;
  // Faixa de situação: "Ver" leva ao grupo certo da lista
  $("#strip").addEventListener("click", (e) => {
    if (e.target.closest("[data-goto]")) { setFilter(e.target.closest("[data-goto]").dataset.goto); return; }
    const b = e.target.closest("[data-strip]");
    if (!b) return;
    if (b.dataset.strip === "attn-ok") {
      const ids = state.queue.items.filter(needsAttention).map((i) => i.id);
      dismissAttention(ids, ids.length === 1 ? "Aviso dispensado. Volta só se aparecer outro problema." : `${ids.length} avisos dispensados. Voltam só se aparecer outro problema.`);
      return;
    }
    if (b.dataset.strip === "fail-ok") {
      try { localStorage.setItem(FAIL_SEEN_KEY, b.dataset.run); } catch (_) {}
      renderStrip();
      return;
    }
    const attnDone = b.dataset.strip === "attn" && state.queue.items.some((i) => needsAttention(i) && i.status === "done");
    setFilter(attnDone ? "all" : "active");
    const g = $('#queue .grp[data-grp="error"]') || $("#queue-wrap");
    g.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
  });
  // Seleção: caixinha em cada vídeo, Shift+clique marca o intervalo
  $("#queue").addEventListener("click", (e) => {
    const cb = e.target.closest("input[data-pick]");
    if (!cb) return;
    const id = cb.closest(".item").dataset.id;
    if (e.shiftKey && state.lastPick && state.lastPick !== id) {
      const ids = visibleIds();
      const [a, b] = [ids.indexOf(state.lastPick), ids.indexOf(id)].sort((x, y) => x - y);
      if (a >= 0) ids.slice(a, b + 1).forEach((x) => (cb.checked ? state.selected.add(x) : state.selected.delete(x)));
    }
    if (cb.checked) state.selected.add(id); else state.selected.delete(id);
    state.lastPick = id;
    syncPicks();
  });
  $("#bulk").addEventListener("click", (e) => { const b = e.target.closest("[data-bulk]"); if (b) bulkAction(b.dataset.bulk); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || $("#editor").open) return;
    if (!$("#run-pop").classList.contains("hidden")) { closeRunPop(); return; }
    if (state.selected.size && !e.target.closest("input, textarea")) { state.selected.clear(); syncPicks(); }
  });
  // Ações com "Desfazer" ainda não gravadas: grava antes de sair da página
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushPending(); });
  addEventListener("pagehide", flushPending);
  addEventListener("beforeunload", (e) => { if (state.pending.length || state.saving.length) { flushPending(); e.preventDefault(); } });
  // Painel de números, visão lista/grade, caixa de adicionar e prévia dos links
  $("#stats").addEventListener("click", (e) => {
    const b = e.target.closest("[data-goto]");
    if (!b) return;
    setFilter(b.dataset.goto);
    $("#queue-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  document.querySelectorAll(".view-toggle [data-view]").forEach((b) => {
    b.onclick = () => { state.view = b.dataset.view; localStorage.setItem("vitrine.view", state.view); render(); };
  });
  $("#fab-add").onclick = () => setAddSheet(true);
  $("#add-close").onclick = () => setAddSheet(false);
  $("#sheet-backdrop").onclick = () => setAddSheet(false);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && $("#add").classList.contains("open")) setAddSheet(false); });
  let previewTimer;
  $("#add-urls").addEventListener("input", () => { clearTimeout(previewTimer); previewTimer = setTimeout(renderLinkPreviews, 250); growAdd(); });
  // Caixa compacta: uma linha que cresce com os links; Enter adiciona, Shift+Enter quebra a linha
  $("#add-urls").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) reviewUrls(); else if (!$("#add-btn").disabled) addUrls();
  });
  $("#link-previews").addEventListener("click", (e) => { const b = e.target.closest("[data-rm]"); if (b) removeLine(Number(b.dataset.rm)); });
  document.querySelectorAll(".seg [data-filter]").forEach((b) => {
    b.onclick = () => setFilter(b.dataset.filter);
  });
  // Processar agora: confirma o que vai acontecer, depois mostra o andamento no próprio botão
  $("#btn-run").setAttribute("aria-haspopup", "dialog");
  $("#btn-run").setAttribute("aria-expanded", "false");
  $("#btn-run").setAttribute("aria-controls", "run-pop");
  $("#btn-run").onclick = (e) => {
    e.stopPropagation();
    if ($("#run-pop").classList.contains("hidden")) openRunPop(); else closeRunPop();
  };
  $("#run-pop").addEventListener("click", (e) => {
    const b = e.target.closest("[data-pop]");
    if (!b) return;
    if (b.dataset.pop === "go") dispatchRun(); else closeRunPop();
  });
  // Menu ⋯ dos grupos da lista de espera: fecha ao clicar fora ou com Esc
  document.addEventListener("click", (e) => {
    document.querySelectorAll(".wb-menu[open]").forEach((d) => { if (!d.contains(e.target)) d.open = false; });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") document.querySelectorAll(".wb-menu[open]").forEach((d) => { d.open = false; d.querySelector("summary").focus(); });
  });
  document.addEventListener("click", (e) => {
    if (!$("#run-pop").classList.contains("hidden") && !e.target.closest("#run-pop, #btn-run")) closeRunPop(false);
  });

  // Barra fixa do envio: leva até o card do vídeo
  $("#updock").onclick = (ev) => {
    const b = ev.target.closest("[data-dock]");
    if (!b) return;
    const find = () => document.querySelector(`#queue .item[data-id="${CSS.escape(b.dataset.dock)}"]`);
    if (!find()) document.querySelector('.seg [data-filter="active"]')?.click();
    const card = find();
    if (!card) return;
    card.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center" });
    card.classList.remove("flash"); void card.offsetWidth; card.classList.add("flash");
  };
  $("#queue").onclick = (ev) => {
    const w = ev.target.closest("[data-wact]");
    if (w) { waitAction(w); return; }
    const btn = ev.target.closest("button[data-act]");
    if (!btn) return;
    if (btn.dataset.act === "focus-add") { setAddSheet(true); return; }
    itemAction(btn.closest(".item").dataset.id, btn.dataset.act, btn);
  };

  // editor
  ["#ed-title", "#ed-desc"].forEach((s) => $(s).addEventListener("input", updateCounters));
  // Tags como etiquetas
  // Perfis de tags
  $("#tag-profiles").addEventListener("click", (e) => {
    const ap = e.target.closest("[data-prof]");
    if (ap) return applyProfile(Number(ap.dataset.prof));
    const rm = e.target.closest("[data-prof-rm]");
    if (rm) removeProfile(Number(rm.dataset.profRm));
  });
  $("#prof-save-open").onclick = () => openProfileSave(true);
  $("#prof-cancel").onclick = () => openProfileSave(false);
  $("#prof-save-btn").onclick = saveProfile;
  $("#prof-name").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); saveProfile(); }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); openProfileSave(false); }
  });
  $("#ed-tagbox").addEventListener("click", (e) => {
    const rm = e.target.closest("[data-tag-rm]");
    if (rm) {
      const tags = editorTags();
      tags.splice(Number(rm.dataset.tagRm), 1);
      setEditorTags(tags);
      $("#ed-tag-new").focus();
    } else if (e.target === e.currentTarget || e.target.id === "ed-tag-pills") $("#ed-tag-new").focus();
  });
  $("#ed-tag-new").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commitTagInput(); }
    else if (e.key === "Backspace" && !e.target.value && editorTags().length) setEditorTags(editorTags().slice(0, -1));
  });
  $("#ed-tag-new").addEventListener("input", (e) => { if (/[,，]/.test(e.target.value)) commitTagInput(); });
  $("#ed-tag-new").addEventListener("blur", commitTagInput);
  // Categoria com busca
  $("#cat-search").addEventListener("input", renderCatPicker);
  $("#cat-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("#cat-results .cat-opt")?.click(); }
  });
  $("#cat-results").addEventListener("click", (e) => { const b = e.target.closest("[data-tid]"); if (b) pickCat(Number(b.dataset.tid)); });
  // Descrição acompanha o título enquanto as duas forem iguais
  $("#ed-title").addEventListener("focus", () => { state.titleBefore = $("#ed-title").value; });
  $("#ed-title").addEventListener("input", () => {
    if ($("#ed-desc").value === state.titleBefore) $("#ed-desc").value = $("#ed-title").value;
    state.titleBefore = $("#ed-title").value;
    updateCounters();
  });
  $("#ed-title").addEventListener("input", updatePreview);
  // Botões de jogo: trocam o 【jogo】 no começo do título e as tags
  $("#ed-game-tags").innerHTML = GAME_TAG_BUTTONS.map(([name, p], i) =>
    `<button type="button" class="ghost small game-tag" data-gtag="${i}" aria-pressed="false" title="Pôr ${p} no começo do título">`
    + `<b>${name}</b> <span lang="zh">${p.slice(1, -1)}</span></button>`).join("")
    // Os outros jogos do canal ficam escondidos atrás de um botão; abrindo, aparecem numa lista corrida
    + `<button type="button" class="ghost small game-tag" data-gtag="none" aria-pressed="false">Sem jogo</button>`
    + `<button type="button" class="ghost small game-tag game-tags-toggle" id="ed-game-more-btn" aria-expanded="false" aria-controls="ed-game-more">`
    + `<span class="gt-more-label">Outros jogos (${GAME_TAG_MORE.length})</span> <span aria-hidden="true">▾</span></button>`
    + `<p class="game-tags-more" id="ed-game-more" hidden>` + GAME_TAG_MORE.map(([name, p], i) =>
      `<span class="gt-item"><button type="button" class="link-btn" data-gtag="${GAME_TAG_BUTTONS.length + i}" aria-pressed="false" title="Pôr ${p} no começo do título">${name}</button>`
      + (i < GAME_TAG_MORE.length - 1 ? `<span class="sep" aria-hidden="true"> ·</span></span> ` : `</span>`)).join("") + `</p>`;
  $("#ed-game-tags").addEventListener("click", (e) => {
    if (e.target.closest("#ed-game-more-btn")) return toggleGameMore();
    const b = e.target.closest("[data-gtag]");
    if (b) applyGame(b.dataset.gtag);
  });
  $("#ed-game").onclick = () => toggleGamePanel();
  initCoverSwap();
  $("#ed-publish").addEventListener("input", updatePreview);
  // "Mais opções": cada linha abre a parte dela; o resumo acompanha o que mudar
  $("#ed-form").addEventListener("click", (e) => {
    const b = e.target.closest("[data-row]");
    if (b) toggleRow(b.dataset.row);
    const f = e.target.closest("[data-fit]");
    if (f) putTitle(titleOptions(fullTitle(state.editing)).find(([k]) => k === f.dataset.fit)[2]);
    if (e.target.closest("#ed-tags-clear")) { state.tagsMine = true; setEditorTags([]); renderAutoTags(); }
    if (e.target.closest("[data-tag-rm], [data-prof]")) { state.tagsMine = true; renderAutoTags(); }
    if (e.target.closest("[data-tid], [data-gtag], #ed-desc-yt, [data-prof]")) setTimeout(renderRows);
  });
  ["input", "change"].forEach((t) => $("#ed-form").addEventListener(t, renderRows));
  $("#ed-title").addEventListener("input", () => { renderFit(); autoTags(); });
  $("#ed-tid").onchange = () => { if ($("#ed-tid").value !== "custom") $("#ed-tid-num").value = $("#ed-tid").value; };
  $("#ed-tid-num").oninput = () => {
    const v = $("#ed-tid-num").value;
    $("#ed-tid").value = [...$("#ed-tid").options].some((o) => o.value === v) ? v : "custom";
    renderCatPicker();
  };
  $("#ed-desc-yt").onclick = () => { $("#ed-desc").value = (state.editing?.yt?.description || "").slice(0, 2000); updateCounters(); };
  document.querySelectorAll('input[name="ed-copyright"], input[name="ed-cover"], input[name="ed-when"]')
    .forEach((r) => r.addEventListener("change", syncEditorVisibility));
  $("#ed-cover-download").onclick = downloadCover;
  $("#ed-cover-file").onchange = () => pickCover($("#ed-cover-file").files[0]);
  $("#ed-save").onclick = () => saveEditor(false);
  $("#ed-approve").onclick = () => saveEditor(true);
  $("#ed-approve-next").onclick = () => saveEditor(true, true);
  $("#ed-prev").onclick = () => editorGo(-1);
  $("#ed-next").onclick = () => editorGo(1);
  $("#editor").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.repeat) {
      e.preventDefault();
      ($("#ed-approve-next").classList.contains("hidden") ? $("#ed-approve") : $("#ed-approve-next")).click();
      return;
    }
    if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); editorGo(e.key === "ArrowLeft" ? -1 : 1); }
  });
  $("#editor").addEventListener("close", () => {
    state.edNav = null;
    state.edSnap = null;
    document.querySelectorAll("#queue .item.editing").forEach((el) => el.classList.remove("editing"));
  });
  $("#ed-delete").onclick = deleteItem;
  $(".ed-menu .wb-pop").addEventListener("click", () => { $(".ed-menu").open = false; });

  if (state.repo && state.token) {
    // Volta de outra página: mostra a fila da última visita na hora e atualiza em seguida
    const cached = cacheGet("fila");
    if (cached?.queue?.items) {
      state.cached = true;
      state.raw = cached.queue;
      state.queue = withPending(cached.queue);
      state.shorts = cached.shorts || [];
      if (cached.bili) setBiliList(cached.bili);
      if (cached.recent) recent.data = cached.recent;
      if (cached.suggest) sug.data = cached.suggest;
      if (cached.ytshorts) yts.data = cached.ytshorts;
      if (cached.views) Object.assign(views, cached.views);
      try { render(); goToPlace(); } catch (_) { /* a atualização logo abaixo desenha de novo */ }
    }
    refresh().then(() => { goToPlace(); takeShared(); });
    addEventListener("online", refresh);
  } else takeShared();
  // Atualiza sozinho enquanto a aba estiver aberta
  // A cada 8 s enquanto houver execução ou vídeo em andamento; a cada 30 s no resto do tempo
  let lastPoll = Date.now();
  setInterval(() => {
    if (document.visibilityState !== "visible" || !state.token) return; // com a revisão aberta a fila continua se atualizando
    const every = isBusy() ? 8000 : 30000;
    if (Date.now() - lastPoll >= every) { lastPoll = Date.now(); refresh(); }
    tick();
  }, 1000);
  // Ao voltar para a aba, atualiza na hora
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.token) { lastPoll = Date.now(); refresh(); }
  });
  // Enquanto algum vídeo estiver sendo enviado, atualiza a barra de progresso a cada 5 s
  setInterval(async () => {
    if (document.visibilityState !== "visible" || !state.token) return;
    if (!state.queue.items.some((i) => i.status === "uploading" || busyTarget(i))) return;
    const before = state.progress?.id;
    await loadProgress();
    // O worker limpa o progresso quando termina: recarrega a fila para mostrar o novo status
    if (before && !state.progress?.id) await loadQueue().catch(() => {});
    render();
  }, 5000);
}

init();
