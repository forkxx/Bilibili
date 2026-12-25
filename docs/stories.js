"use strict";
// Página Stories: monta a imagem "Estamos ao vivo" ou "Novo vídeo no canal" a partir do modelo shorts.psd.
// O modelo (stories/modelo.webp) é a camada de moldura do PSD, com buracos transparentes onde entram
// a thumb do vídeo e o ícone do hexágono. Tudo é desenhado num <canvas> no próprio navegador.
// Coordenadas abaixo estão no espaço do PSD (1024×1536).

const QUEUE_PATH = "queue/queue.json";
const BRANCH = "main";
const W = 1024, H = 1536;

// Thumb: objeto inteligente "BRASIL É CAMPEÃO", levemente girado (cantos tirados do transform do PSD)
const THUMB = (() => {
  const tl = [45.338, 519.826], tr = [968.850, 497.712], bl = [57.794, 1040.026];
  return {
    x: tl[0], y: tl[1],
    a: Math.atan2(tr[1] - tl[1], tr[0] - tl[0]),
    w: Math.hypot(tr[0] - tl[0], tr[1] - tl[1]),
    h: Math.hypot(bl[0] - tl[0], bl[1] - tl[1]),
  };
})();
const THUMB_HIT = [74, 499, 956, 1039];
// Ícones que estavam no PSD, cada um na caixa em que estava posicionado
const ICONS_PRESET = [
  { id: "warcraft", label: "Warcraft", box: [402, 8, 219, 219] },
  { id: "zeus", label: "Zeus", box: [409, 5, 205, 205] },
  { id: "mao", label: "Mão do Rei", box: [420, 28, 190, 190] },
  { id: "elmo", label: "Elmo", box: [409, 20, 184, 184] },
  { id: "torre", label: "Torre", box: [429, 32, 168, 168] },
];
const ICON_CUSTOM_BOX = [422, 27, 180, 180]; // cobre o buraco do hexágono (444–580 × 37–196)
const ICON_HIT = [430, 20, 594, 212];
const LINK_BOX = { x: 272, y: 1058, w: 584, h: 74 };
const SHOWN = 9; // capas à mostra no começo (e a cada "Mostrar mais")
const FORMATS = { story: { w: 1080, h: 1920 }, orig: { w: W, h: H } };

const $ = (s) => document.querySelector(s);
const store = {
  get: (k, d) => { try { return localStorage.getItem(`vitrine.st.${k}`) ?? d; } catch (_) { return d; } },
  set: (k, v) => { try { localStorage.setItem(`vitrine.st.${k}`, v); } catch (_) { /* bloqueado */ } },
};
const state = {
  repo: localStorage.getItem("yt2bili.repo") || "", token: localStorage.getItem("yt2bili.token") || "",
  tpl: store.get("tpl", "vivo"), modelos: {}, ext: {}, thumb: null, thumbName: "story",
  icon: null, iconId: store.get("icon", "warcraft"), iconImgs: {},
  fmt: store.get("fmt", "story"), link: "", videos: [], shown: SHOWN, vid: null,
  tz: 1, tx: 0, ty: 0, iz: 1, ix: 0, iy: 0,
};
const canvas = $("#st-canvas");
const ctx = canvas.getContext("2d");

// ------------------------------------------------------------------ imagens
function loadImg(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("imagem não carregou"));
    img.src = src;
  });
}
const blobImg = (blob) => loadImg(URL.createObjectURL(blob));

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
  return /^[\w-]{11}$/.test(String(url).trim()) ? String(url).trim() : null;
}

/** Só o tamanho real, sem CORS (o YouTube devolve 120×90 quando a resolução não existe). */
function probe(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 120 ? img.naturalWidth : 0);
    img.onerror = () => resolve(0);
    img.src = url;
  });
}

/** Baixa como blob, direto ou por um proxy de imagens com CORS (o i.ytimg.com não libera; sem isso o canvas não exporta). */
async function fetchBlob(url) {
  for (const u of [url, `https://wsrv.nl/?url=${encodeURIComponent(url.replace(/^https?:\/\//, ""))}`]) {
    try {
      const res = await fetch(u, { cache: "no-store" });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (blob.size > 2000 && blob.type.startsWith("image/")) return blob;
    } catch (_) { /* tenta a próxima */ }
  }
  return null;
}

async function useVideo(pick = "") {
  const raw = pick || $("#st-video").value.trim();
  const msg = $("#st-video-msg");
  if (!raw) { msg.textContent = "Escolha uma capa ou cole um link do YouTube."; return; }
  const id = youtubeId(raw);
  const btn = $("#st-video-btn");
  btn.disabled = true;
  msg.textContent = "Buscando a thumb…";
  state.vid = id;
  renderGrid();
  if (id) fillFromVideo(id);
  try {
    let urls;
    if (id) urls = ["maxresdefault.jpg", "sddefault.jpg", "hqdefault.jpg"].map((f) => `https://i.ytimg.com/vi/${id}/${f}`);
    else if (/^https?:\/\/.+\.(jpe?g|png|webp)(\?|$)/i.test(raw)) urls = [raw];
    else { msg.textContent = "Por enquanto só links do YouTube (ou de uma imagem). Para a Twitch, use Enviar imagem."; return; }
    let best = urls[0];
    if (urls.length > 1) {
      const sizes = await Promise.all(urls.map(probe));
      const i = sizes.findIndex((w) => w > 0);
      if (i >= 0) best = urls[i];
    }
    const blob = await fetchBlob(best);
    if (state.vid !== id) return; // já escolheu outro
    if (!blob) { msg.textContent = "Não consegui baixar a thumb. Tente Enviar imagem."; return; }
    setThumb(await blobImg(blob), id || "story");
    msg.textContent = "";
  } catch (e) {
    msg.textContent = `Erro: ${e.message}`;
  } finally {
    btn.disabled = false;
  }
}

function setThumb(img, name) {
  state.thumb = img;
  state.thumbName = String(name || "story").replace(/[^\w-]/g, "").slice(0, 40) || "story";
  state.tz = 1; state.tx = 0; state.ty = 0;
  $("#st-thumb-zoom").value = 100;
  draw();
}

async function selectIcon(id) {
  const p = ICONS_PRESET.find((x) => x.id === id) || ICONS_PRESET[0];
  state.iconId = p.id;
  store.set("icon", p.id);
  state.iconImgs[p.id] ||= await loadImg(`stories/icons/${p.id}.png`);
  if (state.iconId !== p.id) return;
  state.icon = state.iconImgs[p.id];
  resetIcon();
  renderIcons();
}

function resetIcon() { state.iz = 1; state.ix = 0; state.iy = 0; $("#st-icon-zoom").value = 100; draw(); }

function renderIcons() {
  $("#st-icons").innerHTML = ICONS_PRESET.map((p) =>
    `<button type="button" role="radio" aria-checked="${p.id === state.iconId}" data-icon-id="${p.id}" title="${p.label}">
      <img src="stories/icons/${p.id}.png" alt="${p.label}" width="48" height="48"></button>`).join("") +
    (state.iconId === "custom" ? `<button type="button" role="radio" aria-checked="true" title="Enviado"><img src="${state.icon?.src || ""}" alt="Ícone enviado" width="48" height="48"></button>` : "");
}

// ------------------------------------------------------------------ desenho
/** Desenha `img` cobrindo w×h (como object-fit: cover), com zoom e deslocamento já limitados. */
function cover(c, img, w, h, z, ox, oy) {
  const s = Math.max(w / img.naturalWidth, h / img.naturalHeight) * z;
  const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
  c.drawImage(img, (w - dw) / 2 + ox, (h - dh) / 2 + oy, dw, dh);
}
function clampPan(img, w, h, z, ox, oy) {
  if (!img) return [0, 0];
  const s = Math.max(w / img.naturalWidth, h / img.naturalHeight) * z;
  const mx = Math.max(0, (img.naturalWidth * s - w) / 2), my = Math.max(0, (img.naturalHeight * s - h) / 2);
  return [Math.max(-mx, Math.min(mx, ox)), Math.max(-my, Math.min(my, oy))];
}

function layout() {
  const f = FORMATS[state.fmt] || FORMATS.story;
  const s = f.w / W;
  return { ...f, s, oy: 0 }; // 9:16: o modelo fica no topo e estica por dentro (ver extendModelo)
}

function drawContent(c) {
  // thumb
  c.save();
  c.translate(THUMB.x, THUMB.y);
  c.rotate(THUMB.a);
  c.beginPath(); c.rect(0, 0, THUMB.w, THUMB.h); c.clip();
  if (state.thumb) cover(c, state.thumb, THUMB.w, THUMB.h, state.tz, state.tx, state.ty);
  else {
    c.fillStyle = "#1d1a14"; c.fillRect(0, 0, THUMB.w, THUMB.h);
    c.fillStyle = "#8a8170"; c.font = "600 34px Inter, system-ui, sans-serif"; c.textAlign = "center"; c.textBaseline = "middle";
    c.fillText("Escolha o vídeo para a thumb", THUMB.w / 2, THUMB.h / 2);
  }
  c.restore();
  // ícone
  if (state.icon) {
    const b = state.iconId === "custom" ? ICON_CUSTOM_BOX : (ICONS_PRESET.find((p) => p.id === state.iconId) || ICONS_PRESET[0]).box;
    c.save();
    c.translate(b[0], b[1]);
    c.beginPath(); c.rect(0, 0, b[2], b[3]); c.clip();
    cover(c, state.icon, b[2], b[3], state.iz, state.ix, state.iy);
    c.restore();
  }
}

function drawLink(c) {
  const text = state.link.trim();
  if (text) {
    let size = 36;
    const font = (px) => `800 ${px}px Inter, system-ui, sans-serif`;
    c.font = font(size);
    while (size > 16 && c.measureText(text).width > LINK_BOX.w - 32) c.font = font(--size);
    c.fillStyle = "#ffffff"; c.textAlign = "center"; c.textBaseline = "middle";
    c.shadowColor = "rgba(0,0,0,.6)"; c.shadowBlur = 6;
    c.fillText(text, LINK_BOX.x + LINK_BOX.w / 2, LINK_BOX.y + LINK_BOX.h / 2 + 1);
    c.shadowBlur = 0;
  }
}

// No 9:16 o modelo ocupa a largura toda e ganha altura numa faixa vazia logo acima do rodapé:
// as linhas 1328–1358 (fundo liso) são repetidas em vai e volta, então não sobra espaço em cima nem embaixo.
const SPLIT = 1345, PING = [1328, 1358];
function extendModelo(img, extra) {
  const c = document.createElement("canvas");
  c.width = W; c.height = H + extra;
  const x = c.getContext("2d");
  x.drawImage(img, 0, 0, W, SPLIT, 0, 0, W, SPLIT);
  const span = PING[1] - PING[0];
  const tri = (u) => { const m = ((u % (2 * span)) + 2 * span) % (2 * span); return m <= span ? m : 2 * span - m; };
  for (let i = 0; i < extra; i++) x.drawImage(img, 0, PING[0] + tri(SPLIT - PING[0] + i), W, 1, 0, SPLIT + i, W, 1);
  x.drawImage(img, 0, SPLIT, W, H - SPLIT, 0, SPLIT + extra, W, H - SPLIT);
  return c;
}
function modeloFor(L) {
  const img = state.modelos[state.tpl];
  if (!img) return null;
  const extra = Math.round(L.h / L.s) - H;
  if (extra <= 0) return img;
  const key = `${state.tpl}:${extra}`;
  state.ext[key] ||= extendModelo(img, extra);
  return state.ext[key];
}

function draw() {
  const L = layout();
  if (canvas.width !== L.w || canvas.height !== L.h) { canvas.width = L.w; canvas.height = L.h; }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = "#0d0c09";
  ctx.fillRect(0, 0, L.w, L.h);
  ctx.setTransform(L.s, 0, 0, L.s, 0, 0);
  drawContent(ctx);
  const m = modeloFor(L);
  if (m) ctx.drawImage(m, 0, 0, W, L.h / L.s);
  drawLink(ctx);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

// ------------------------------------------------------------------ arrastar na prévia
function toTemplate(ev) {
  const r = canvas.getBoundingClientRect();
  const L = layout();
  const px = (ev.clientX - r.left) * (canvas.width / r.width);
  const py = (ev.clientY - r.top) * (canvas.height / r.height);
  return [px / L.s, (py - L.oy) / L.s];
}
const inside = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];

function initDrag() {
  let drag = null;
  canvas.addEventListener("pointerdown", (ev) => {
    const p = toTemplate(ev);
    const what = inside(p, ICON_HIT) && state.icon ? "icon" : inside(p, THUMB_HIT) && state.thumb ? "thumb" : null;
    if (!what) return;
    drag = { what, p };
    canvas.setPointerCapture(ev.pointerId);
    canvas.classList.add("dragging");
    ev.preventDefault();
  });
  canvas.addEventListener("pointermove", (ev) => {
    const p = toTemplate(ev);
    if (!drag) {
      canvas.style.cursor = (inside(p, ICON_HIT) && state.icon) || (inside(p, THUMB_HIT) && state.thumb) ? "grab" : "";
      return;
    }
    const dx = p[0] - drag.p[0], dy = p[1] - drag.p[1];
    drag.p = p;
    if (drag.what === "thumb") {
      const ca = Math.cos(-THUMB.a), sa = Math.sin(-THUMB.a);
      [state.tx, state.ty] = clampPan(state.thumb, THUMB.w, THUMB.h, state.tz, state.tx + dx * ca - dy * sa, state.ty + dx * sa + dy * ca);
    } else {
      const b = state.iconId === "custom" ? ICON_CUSTOM_BOX : ICONS_PRESET.find((x) => x.id === state.iconId).box;
      [state.ix, state.iy] = clampPan(state.icon, b[2], b[3], state.iz, state.ix + dx, state.iy + dy);
    }
    draw();
  });
  const end = () => { drag = null; canvas.classList.remove("dragging"); };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
}

// ------------------------------------------------------------------ exportar
function exportBlob() {
  return new Promise((resolve, reject) => {
    try { canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("falhou ao gerar"))), "image/png"); } catch (e) { reject(e); }
  });
}
const fileName = () => `stories-${state.tpl}-${state.thumbName}-${state.fmt === "story" ? "1080x1920" : "1024x1536"}.png`;

async function download() {
  try {
    const blob = await exportBlob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = fileName();
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (e) {
    toast("Não deu para gerar a imagem.", { error: true, ms: 15000, action: { label: "Tentar de novo", fn: download } });
  }
}

async function share() {
  try {
    const file = new File([await exportBlob()], fileName(), { type: "image/png" });
    await navigator.share({ files: [file] });
  } catch (e) {
    if (e.name !== "AbortError") toast("Não deu para compartilhar. Baixe a imagem e mande pelo aplicativo.", { error: true, ms: 15000, action: { label: "Baixar", fn: download } });
  }
}

// ------------------------------------------------------------------ fila (opcional, precisa do token)
/** Um arquivo JSON do repositório. */
async function ghJson(path) {
  const res = await fetch(`https://api.github.com/repos/${state.repo}/contents/${path}?ref=${BRANCH}`, {
    cache: "no-store",
    headers: { Accept: "application/vnd.github.raw+json", Authorization: `Bearer ${state.token}`, "X-GitHub-Api-Version": "2022-11-28" },
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  return res.json();
}

/** Os vídeos para escolher pela capa: os últimos do canal e os da fila, do mais novo ao mais antigo, sem Shorts. */
async function loadVideos() {
  const saved = cacheGet("stories-videos");
  if (saved) { state.videos = saved; renderGrid(); }
  if (!state.repo || !state.token) { renderGrid(); return; }
  const none = () => null;
  const [yt, q, sent] = await Promise.all([ghJson("data/youtube.json").catch(none), ghJson(QUEUE_PATH).catch(none), ghJson("queue/sent.json").catch(none)]);
  const seen = new Map();
  const add = (id, title) => { if (id && !seen.has(id)) seen.set(id, { id, title: title || "" }); };
  (yt?.videos || []).filter((v) => !v.short).forEach((v) => add(v.id, v.title));
  joinQueue({ items: q?.items || [] }, sent).items.slice().reverse()
    .filter((i) => !/\/shorts\//.test(i.url || "")).forEach((i) => add(youtubeId(i.url || ""), i.yt?.title || i.title));
  if (!seen.size) { renderGrid(); return; }
  state.videos = [...seen.values()];
  cachePut("stories-videos", state.videos);
  renderGrid();
}

function renderGrid() {
  const list = state.videos.slice(0, state.shown);
  // O vídeo escolhido continua à vista mesmo se não está entre os primeiros
  const cur = state.videos.find((v) => v.id === state.vid);
  if (cur && !list.includes(cur)) list.splice(-1, 1, cur);
  $("#st-grid").innerHTML = list.map((v) => `<button type="button" role="radio" aria-checked="${v.id === state.vid}" data-yt="${uiEsc(v.id)}" title="${uiEsc(v.title)}">
      <img src="https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg" alt="" loading="lazy" width="320" height="180">
      <span>${uiEsc(v.title || v.id)}</span></button>`).join("");
  $("#st-more").classList.toggle("hidden", state.videos.length <= state.shown);
}

// Ícone do hexágono de cada jogo, pelo título do vídeo; os outros jogos de estratégia ficam com a torre
const GAME_ICONS = [
  ["warcraft", /warcraft|\bwc3\b|魔兽争霸/i],
  ["zeus", /age of mythology|\baom\b|神话时代/i],
  ["elmo", /age of empires\s*(2|ii)\b|\baoe\s*2|帝国时代2/i],
  ["torre", /age of empires|\baoe|starcraft|\bsc2\b|middle[\s-]*earth|\bbfme|帝国时代|星际争霸|中土之战/i],
];
const SHORT_LINK = /^youtu\.be\/[\w-]{11}$/;

/** Preenche o ícone do jogo e o link curto do vídeo. O link do "ao vivo" que você digitou (ex.: Twitch) fica. */
async function fillFromVideo(id) {
  if (state.tpl === "novo" || !state.link.trim() || SHORT_LINK.test(state.link.trim())) setLink(`youtu.be/${id}`);
  let title = state.videos.find((v) => v.id === id)?.title;
  if (!title) {
    try {
      const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`);
      if (res.ok) title = (await res.json()).title;
    } catch (_) { /* sem o título: o ícone fica como está */ }
  }
  const game = GAME_ICONS.find(([, rx]) => rx.test(title || ""));
  if (game && state.vid === id) selectIcon(game[0]);
}

function setLink(text) {
  state.link = text;
  $("#st-link").value = text;
  store.set(`link.${state.tpl}`, text);
  draw();
}

// ------------------------------------------------------------------ início
async function readFile(input, fn) {
  const f = input.files?.[0];
  input.value = "";
  if (!f) return;
  try { fn(await blobImg(f), f.name.replace(/\.[^.]+$/, "")); } catch (_) { toast("Não consegui abrir essa imagem.", true); }
}

const TEMPLATES = { vivo: "stories/modelo.webp", novo: "stories/modelo-novo.webp" };
async function setTpl(tpl, keep = true) {
  state.tpl = TEMPLATES[tpl] ? tpl : "vivo";
  if (keep) store.set("tpl", state.tpl);
  document.querySelectorAll("[data-tpl]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tpl === state.tpl)));
  // Cada modelo guarda o seu link: o do "ao vivo" costuma ser sempre o mesmo, o do vídeo novo muda
  const own = store.get(`link.${state.tpl}`, state.tpl === "vivo" ? store.get("link", "") : "");
  state.link = state.vid && (state.tpl === "novo" || !own || SHORT_LINK.test(own)) ? `youtu.be/${state.vid}` : own;
  $("#st-link").value = state.link;
  try { state.modelos[state.tpl] ||= await loadImg(TEMPLATES[state.tpl]); } catch (_) { toast("Não consegui carregar o modelo.", true); }
  draw();
}

function setFmt(fmt) {
  state.fmt = FORMATS[fmt] ? fmt : "story";
  store.set("fmt", state.fmt);
  document.querySelectorAll("[data-fmt]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.fmt === state.fmt)));
  draw();
}

async function init() {
  setFmt(state.fmt);
  renderIcons();
  initDrag();

  $("#st-video-btn").onclick = () => useVideo();
  $("#st-video").addEventListener("keydown", (e) => { if (e.key === "Enter") useVideo(); });
  $("#st-grid").onclick = (e) => {
    const b = e.target.closest("[data-yt]");
    if (!b) return;
    $("#st-video").value = "";
    useVideo(b.dataset.yt);
    document.querySelector(`[data-yt="${CSS.escape(b.dataset.yt)}"]`)?.focus({ preventScroll: true });
  };
  $("#st-more").onclick = () => { state.shown += SHOWN; renderGrid(); };
  $("#st-video").addEventListener("change", () => { if (youtubeId($("#st-video").value)) useVideo(); });
  $("#st-thumb-file").onchange = (e) => readFile(e.target, setThumb);
  $("#st-icon-file").onchange = (e) => readFile(e.target, (img) => { state.icon = img; state.iconId = "custom"; resetIcon(); renderIcons(); });
  $("#st-icons").onclick = (e) => { const b = e.target.closest("[data-icon-id]"); if (b) selectIcon(b.dataset.iconId); };
  $("#st-thumb-zoom").oninput = (e) => {
    state.tz = e.target.value / 100;
    [state.tx, state.ty] = clampPan(state.thumb, THUMB.w, THUMB.h, state.tz, state.tx, state.ty);
    draw();
  };
  $("#st-icon-zoom").oninput = (e) => {
    state.iz = e.target.value / 100;
    const b = state.iconId === "custom" ? ICON_CUSTOM_BOX : ICONS_PRESET.find((x) => x.id === state.iconId).box;
    [state.ix, state.iy] = clampPan(state.icon, b[2], b[3], state.iz, state.ix, state.iy);
    draw();
  };
  $("#st-link").oninput = (e) => { state.link = e.target.value; store.set(`link.${state.tpl}`, state.link); draw(); };
  document.querySelectorAll("[data-tpl]").forEach((b) => { b.onclick = () => setTpl(b.dataset.tpl); });
  document.querySelectorAll("[data-fmt]").forEach((b) => { b.onclick = () => setFmt(b.dataset.fmt); });
  $("#st-reset").onclick = () => {
    state.tz = 1; state.tx = 0; state.ty = 0; $("#st-thumb-zoom").value = 100;
    resetIcon();
  };
  $("#st-download").onclick = download;
  try {
    if (navigator.canShare && navigator.canShare({ files: [new File([""], "a.png", { type: "image/png" })] })) {
      $("#st-share").classList.remove("hidden");
      $("#st-share").onclick = share;
    }
  } catch (_) { /* sem compartilhar */ }

  // Vindo da Fila ("Fazer story"): modelo certo sem mudar o que você deixou escolhido
  const params = new URLSearchParams(location.search);
  if (TEMPLATES[params.get("modelo")]) await setTpl(params.get("modelo"), false);
  else await setTpl(state.tpl);
  await selectIcon(state.iconId === "custom" ? "warcraft" : state.iconId);
  if (document.fonts?.load) document.fonts.load("800 36px Inter").then(draw).catch(() => {});
  draw();

  // stories.html?url=<link do YouTube> já abre com a thumb do vídeo
  const pre = params.get("url");
  if (pre) useVideo(pre);
  loadVideos();
}

init();
