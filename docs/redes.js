"use strict";
// Página "Postar nas redes": um texto e uma mídia, você marca as redes e o post sai em todas.
// Rede conectada (X, Instagram, Threads, Bluesky com os secrets): o GitHub Actions posta sozinho (worker/redes.py).
// As outras, e sempre TikTok e Kwai: o site deixa o arquivo e o texto prontos e abre o app para você terminar.
//
// O arquivo enviado vai em pedaços para a API de blobs do GitHub (sem commit nem branch); o worker junta, deixa no
// formato que as redes aceitam e guarda por 14 dias.

const DATA_PATH = "redes/posts.json", JOBS_PATH = "shorts/jobs.json";
const WORKFLOW = "redes.yml";
const BRANCH = "main";
const CHUNK = 16 * 1024 * 1024;
const MAX_FILE = 1.5e9;
const IMG_EDGE = 2160;
const TEXT_KEY = "vitrine.redes.texto", NETS_KEY = "vitrine.redes.marcadas";

// api: posta sozinha quando conectada. max: limite do texto. compose: abre a rede (com o texto, onde ela aceita).
const NETS = [
  { id: "x", name: "X", color: "#000", api: true, max: 280, compose: (t) => `https://x.com/intent/post?text=${encodeURIComponent(t)}` },
  { id: "instagram", name: "Instagram", color: "#d62976", api: true, max: 2200, media: true, compose: () => "https://www.instagram.com/" },
  { id: "tiktok", name: "TikTok", color: "#111", max: 2200, media: true, compose: () => "https://www.tiktok.com/tiktokstudio/upload",
    why: "O TikTok só libera post público automático para apps aprovados, e não aprova app de uso próprio. Aqui o vídeo e o texto ficam prontos e você termina no app." },
  { id: "threads", name: "Threads", color: "#000", api: true, max: 500, compose: (t) => `https://www.threads.com/intent/post?text=${encodeURIComponent(t)}` },
  { id: "bluesky", name: "Bluesky", color: "#1185fe", api: true, max: 300, compose: (t) => `https://bsky.app/intent/compose?text=${encodeURIComponent(t)}` },
  { id: "kwai", name: "Kwai", color: "#ff5000", media: true, compose: () => "https://www.kwai.com/",
    why: "O Kwai não tem uma forma aberta de postar por fora do app. Aqui o vídeo e o texto ficam prontos e você termina no app." },
];
const netOf = (id) => NETS.find((n) => n.id === id);

// Passo a passo para conectar cada rede (os secrets são lidos em .github/workflows/redes.yml)
const SETUP = {
  bluesky: { time: "2 minutos, grátis", secrets: ["BLUESKY_HANDLE", "BLUESKY_APP_PASSWORD"], steps: [
    `Abra <a href="https://bsky.app/settings/app-passwords" target="_blank" rel="noopener">Senhas de app no Bluesky</a> e crie uma senha.`,
    `Crie o secret <code>BLUESKY_HANDLE</code> com o seu usuário (ex.: <code>nome.bsky.social</code>) e o <code>BLUESKY_APP_PASSWORD</code> com a senha criada.`,
    `Para postar vídeo, o e-mail da conta precisa estar confirmado no Bluesky.`] },
  x: { time: "10 minutos, pago por post", secrets: ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"], steps: [
    `Entre no <a href="https://console.x.com" target="_blank" rel="noopener">painel de desenvolvedor do X</a>, crie um app e compre créditos. O X cobra US$ 0,015 por post e US$ 0,20 quando o post tem link.`,
    `Nas permissões do app, escolha <b>Read and write</b> antes de gerar os tokens.`,
    `Em Keys and tokens, copie API Key, API Key Secret, Access Token e Access Token Secret para os secrets <code>X_API_KEY</code>, <code>X_API_SECRET</code>, <code>X_ACCESS_TOKEN</code> e <code>X_ACCESS_SECRET</code>.`] },
  threads: { time: "15 minutos, grátis", secrets: ["THREADS_TOKEN"], steps: [
    `Em <a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">Meta for Developers</a>, crie um app com o caso de uso <b>Access the Threads API</b> e adicione a permissão <code>threads_content_publish</code>.`,
    `Em App roles, convide a sua conta como <b>Threads Tester</b> e aceite no Threads, em Configurações da conta, Permissões do site.`,
    `Gere um token de longa duração para a sua conta e salve no secret <code>THREADS_TOKEN</code>. A Vitrine renova o token sozinha.`] },
  instagram: { time: "15 minutos, grátis", secrets: ["INSTAGRAM_TOKEN"], steps: [
    `A conta precisa ser profissional (Criador ou Empresa). Dá para mudar no app do Instagram.`,
    `Em <a href="https://developers.facebook.com/apps" target="_blank" rel="noopener">Meta for Developers</a>, crie um app com o caso de uso <b>Manage messaging &amp; content on Instagram</b> e adicione a permissão <code>instagram_business_content_publish</code>.`,
    `Em <b>API setup with Instagram login</b>, adicione a sua conta, clique em <b>Generate token</b> e salve no secret <code>INSTAGRAM_TOKEN</code>. A Vitrine renova o token sozinha.`] },
};

// Logos das redes: Simple Icons (CC0)
const LOGOS = {
  x: "M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z",
  instagram: "M7.0301.084c-1.2768.0602-2.1487.264-2.911.5634-.7888.3075-1.4575.72-2.1228 1.3877-.6652.6677-1.075 1.3368-1.3802 2.127-.2954.7638-.4956 1.6365-.552 2.914-.0564 1.2775-.0689 1.6882-.0626 4.947.0062 3.2586.0206 3.6671.0825 4.9473.061 1.2765.264 2.1482.5635 2.9107.308.7889.72 1.4573 1.388 2.1228.6679.6655 1.3365 1.0743 2.1285 1.38.7632.295 1.6361.4961 2.9134.552 1.2773.056 1.6884.069 4.9462.0627 3.2578-.0062 3.668-.0207 4.9478-.0814 1.28-.0607 2.147-.2652 2.9098-.5633.7889-.3086 1.4578-.72 2.1228-1.3881.665-.6682 1.0745-1.3378 1.3795-2.1284.2957-.7632.4966-1.636.552-2.9124.056-1.2809.0692-1.6898.063-4.948-.0063-3.2583-.021-3.6668-.0817-4.9465-.0607-1.2797-.264-2.1487-.5633-2.9117-.3084-.7889-.72-1.4568-1.3876-2.1228C21.2982 1.33 20.628.9208 19.8378.6165 19.074.321 18.2017.1197 16.9244.0645 15.6471.0093 15.236-.005 11.977.0014 8.718.0076 8.31.0215 7.0301.0839m.1402 21.6932c-1.17-.0509-1.8053-.2453-2.2287-.408-.5606-.216-.96-.4771-1.3819-.895-.422-.4178-.6811-.8186-.9-1.378-.1644-.4234-.3624-1.058-.4171-2.228-.0595-1.2645-.072-1.6442-.079-4.848-.007-3.2037.0053-3.583.0607-4.848.05-1.169.2456-1.805.408-2.2282.216-.5613.4762-.96.895-1.3816.4188-.4217.8184-.6814 1.3783-.9003.423-.1651 1.0575-.3614 2.227-.4171 1.2655-.06 1.6447-.072 4.848-.079 3.2033-.007 3.5835.005 4.8495.0608 1.169.0508 1.8053.2445 2.228.408.5608.216.96.4754 1.3816.895.4217.4194.6816.8176.9005 1.3787.1653.4217.3617 1.056.4169 2.2263.0602 1.2655.0739 1.645.0796 4.848.0058 3.203-.0055 3.5834-.061 4.848-.051 1.17-.245 1.8055-.408 2.2294-.216.5604-.4763.96-.8954 1.3814-.419.4215-.8181.6811-1.3783.9-.4224.1649-1.0577.3617-2.2262.4174-1.2656.0595-1.6448.072-4.8493.079-3.2045.007-3.5825-.006-4.848-.0608M16.953 5.5864A1.44 1.44 0 1 0 18.39 4.144a1.44 1.44 0 0 0-1.437 1.4424M5.8385 12.012c.0067 3.4032 2.7706 6.1557 6.173 6.1493 3.4026-.0065 6.157-2.7701 6.1506-6.1733-.0065-3.4032-2.771-6.1565-6.174-6.1498-3.403.0067-6.156 2.771-6.1496 6.1738M8 12.0077a4 4 0 1 1 4.008 3.9921A3.9996 3.9996 0 0 1 8 12.0077",
  tiktok: "M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z",
  threads: "M18.263 11.097c-.03-3.486-1.92-5.586-5.111-5.586-2.13 0-3.922.963-4.863 2.499l2.062 1.438c.535-.843 1.272-1.543 2.628-1.543 1.528 0 2.318.85 2.544 2.431a15 15 0 0 0-2.236-.173c-4.125 0-6.068 1.867-6.068 4.336s1.943 3.99 4.804 3.99c3.139 0 5.013-2.115 5.781-4.735.798.361 1.348 1.204 1.348 2.47 0 3.387-3.907 5.232-7.22 5.232-4.885 0-8.077-3.207-8.077-8.424 0-6.392 4.223-10.487 9.9-10.487 3.808 0 5.69 1.671 6.97 3.914l2.108-1.475C21.44 2.078 18.331 0 13.663 0 6.227 0 1.168 5.277 1.168 12.934c0 7 4.953 11.066 10.856 11.066 4.878 0 9.809-2.846 9.809-7.716 0-2.545-1.46-4.231-3.569-5.187m-6.33 4.855c-1.077 0-2.026-.512-2.026-1.453 0-1.483 1.822-1.934 3.606-1.934.678 0 1.34.045 1.927.173-.422 1.927-1.671 3.215-3.508 3.214Z",
  bluesky: "M5.202 2.857C7.954 4.922 10.913 9.11 12 11.358c1.087-2.247 4.046-6.436 6.798-8.501C20.783 1.366 24 .213 24 3.883c0 .732-.42 6.156-.667 7.037-.856 3.061-3.978 3.842-6.755 3.37 4.854.826 6.089 3.562 3.422 6.299-5.065 5.196-7.28-1.304-7.847-2.97-.104-.305-.152-.448-.153-.327 0-.121-.05.022-.153.327-.568 1.666-2.782 8.166-7.847 2.97-2.667-2.737-1.432-5.473 3.422-6.3-2.777.473-5.899-.308-6.755-3.369C.42 10.04 0 4.615 0 3.883c0-3.67 3.217-2.517 5.202-1.026",
  // O Kwai não tem logo livre: câmera simples
  kwai: "M5 9.5h9a3 3 0 0 1 3 3V19a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3v-6.500a3 3 0 0 1 3-3zM18.500 13.500l3.500-2v8.500l-3.500-2zM6.500 1.500a3.500 3.500 0 1 0 0 7 3.500 3.500 0 0 0 0-7zM13.500 2.500a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
};
const logo = (id) => `<svg class="rs-logo" viewBox="0 0 24 24" aria-hidden="true"><path d="${LOGOS[id]}"/></svg>`;

const $ = (s, el = document) => el.querySelector(s);
const esc = uiEsc;
const readLs = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } };
const state = {
  repo: "", token: "", data: { items: [], conexoes: {} }, sha: null, cuts: null, timer: null,
  media: null, // { kind, file, url } do aparelho ou { kind, src, still, name } de um corte pronto
  nets: new Set(readLs(NETS_KEY, [])), texts: {}, sending: false, allCuts: false,
  files: new Map(), // id do post -> arquivo que ainda está neste aparelho (compartilhar na hora)
  blobs: new Map(), // id do post -> { file } já baixado, ou { pct } baixando
  testing: null,
};

// ------------------------------------------------------------------ utils
function b64encodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const b64decodeUtf8 = (b64) => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0)));
const blobToB64 = (blob) => new Promise((ok, no) => {
  const r = new FileReader();
  r.onload = () => ok(r.result.slice(r.result.indexOf(",") + 1));
  r.onerror = () => no(new Error("Não consegui ler o arquivo."));
  r.readAsDataURL(blob);
});
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rawUrl = (path, ref = BRANCH) => `https://raw.githubusercontent.com/${state.repo}/${ref}/${path}`;

const graphemes = typeof Intl !== "undefined" && Intl.Segmenter
  ? (s) => [...new Intl.Segmenter("pt", { granularity: "grapheme" }).segment(s)].map((x) => x.segment) : (s) => [...s];
const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
/** Tamanho do texto pela conta de cada rede: no X todo link vale 23 e emoji vale 2; no Threads emoji conta em bytes. */
function textLen(net, text) {
  if (net === "x") {
    const rest = text.replace(/https?:\/\/\S+/g, "");
    const links = (text.match(/https?:\/\/\S+/g) || []).length;
    return links * 23 + graphemes(rest).reduce((n, g) => n + (EMOJI.test(g) ? 2
      : [...g].reduce((k, c) => { const p = c.codePointAt(0); return k + (p <= 4351 || (p >= 8192 && p <= 8205) || (p >= 8208 && p <= 8223) || (p >= 8242 && p <= 8247) ? 1 : 2); }, 0)), 0);
  }
  if (net === "bluesky") return graphemes(text).length;
  if (net === "threads") return graphemes(text).reduce((n, g) => n + (EMOJI.test(g) ? new TextEncoder().encode(g).length : [...g].length), 0);
  return [...text].length;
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

async function loadData() {
  let changed;
  try {
    const f = await gh(`/contents/${DATA_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    changed = f.sha !== state.sha;
    state.data = JSON.parse(b64decodeUtf8(f.content));
    state.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    changed = state.sha !== "";
    state.data = {};
    state.sha = "";
  }
  state.data.items ||= [];
  state.data.conexoes ||= {};
  return changed;
}

/** Lê a versão mais nova, aplica `fn` e grava. Repete em caso de conflito. */
async function mutate(fn, message) {
  for (let attempt = 0; attempt < 6; attempt++) {
    await loadData();
    fn(state.data);
    try {
      const body = { message: `redes: ${message}`, branch: BRANCH, content: b64encodeUtf8(JSON.stringify(state.data, null, 2) + "\n") };
      if (state.sha) body.sha = state.sha;
      const res = await gh(`/contents/${DATA_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      state.sha = res.content.sha;
      cachePut("redes", state.data);
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await sleep(700 * (attempt + 1));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}
const post = (id) => state.data.items.find((p) => p.id === id);
const connected = (n) => !!n.api && !!state.data.conexoes[n.id]?.ok;

// ------------------------------------------------------------------ escolher a mídia
async function loadCuts() {
  try {
    const f = await gh(`/contents/${JOBS_PATH}?ref=${BRANCH}`);
    const d = JSON.parse(b64decodeUtf8(f.content));
    state.cuts = d.items.flatMap((j) => (j.clips || []).filter((c) => c.status === "done").flatMap((c) => {
      const file = c.files?.["9:16"] || Object.values(c.files || {})[0] || (c.file_url && { url: c.file_url, size: c.file_size });
      return file?.url ? [{ key: `${j.id}/${c.id}`, kind: "video", src: file.url, still: c.still || j.frame || "", at: c.rendered_at || "",
        name: /^Corte( manual)? [\d:]+$/.test(c.title || "") ? j.yt?.title || c.title : c.title || j.yt?.title || "Corte" }] : [];
    })).sort((a, b) => b.at.localeCompare(a.at));
  } catch (_) { state.cuts = []; } // sem cortes ainda: fica só o botão de enviar
  const want = new URLSearchParams(location.search).get("corte");
  const cut = want && state.cuts.find((c) => c.key === want);
  if (cut) {
    pickCut(cut);
    history.replaceState(history.state, "", location.pathname);
  }
  renderMedia();
}

function pickCut(cut) {
  dropFile();
  state.media = { ...cut };
  const box = $("#rs-text");
  if (!box.value.trim()) { box.value = cut.name; saveText(); }
  renderForm();
}
function dropFile() {
  if (state.media?.url) URL.revokeObjectURL(state.media.url);
  state.media = null;
}
function pickFile(file) {
  if (!file || state.sending) return;
  const kind = file.type.startsWith("image/") || /\.(jpe?g|png|webp|heic)$/i.test(file.name) ? "image"
    : file.type.startsWith("video/") || /\.(mp4|mov|mkv|webm|m4v)$/i.test(file.name) ? "video" : "";
  if (!kind) { toast("Escolha uma foto ou um vídeo.", true); return; }
  if (file.size > MAX_FILE) { toast("Esse vídeo passa de 1,5 GB. Escolha um arquivo menor.", true); return; }
  dropFile();
  state.media = { kind, file, name: file.name, url: URL.createObjectURL(file) };
  renderForm();
}

function renderMedia() {
  const m = state.media, cuts = state.cuts || [];
  $("#rs-chosen").innerHTML = m ? `<div class="rs-chosen">
      ${m.kind === "image" ? `<img src="${esc(m.url)}" alt="">` : `<video src="${esc(m.url || m.src)}" controls playsinline preload="metadata"${m.still ? ` poster="${esc(rawUrl(m.still))}"` : ""}></video>`}
      <div><b class="clamp">${esc(m.name)}</b><button type="button" class="ghost small" data-drop>${icon("x")}Tirar</button></div></div>` : "";
  $("#rs-file-l").textContent = m ? "Trocar o arquivo" : "Enviar foto ou vídeo";
  const show = state.allCuts ? cuts : cuts.slice(0, 6);
  $("#rs-cuts").innerHTML = m || !cuts.length ? "" : `<p class="rs-lbl">Ou use um corte pronto</p>
    <div class="rs-cuts">${show.map((c) => `<button type="button" data-cut="${esc(c.key)}">
      <span class="rs-still">${c.still ? `<img src="${esc(rawUrl(c.still))}" alt="" loading="lazy">` : icon("film")}</span><span class="clamp">${esc(c.name)}</span></button>`).join("")}</div>
    ${cuts.length > show.length ? `<button type="button" class="link-btn small" data-more>Ver os ${cuts.length} cortes</button>` : ""}`;
}

// ------------------------------------------------------------------ texto e redes
const mainText = () => $("#rs-text").value.trim();
const textFor = (id) => (state.texts[id]?.trim() || mainText());
const marked = () => NETS.filter((n) => state.nets.has(n.id) && !(n.media && !state.media));
function saveText() { try { localStorage.setItem(TEXT_KEY, JSON.stringify($("#rs-text").value)); } catch (_) { /* cheio */ } }

function renderNets() {
  $("#rs-nets").innerHTML = NETS.map((n) => {
    const off = n.media && !state.media, on = state.nets.has(n.id) && !off;
    const c = state.data.conexoes[n.id];
    const sub = off ? "Precisa de foto ou vídeo" : connected(n) ? `Sai sozinho${c.name ? ` em ${c.name}` : ""}` : "Você termina no app";
    const len = on && n.max ? textLen(n.id, textFor(n.id)) : 0;
    return `<button type="button" class="rs-net" data-net="${n.id}" aria-pressed="${on}"${off ? " disabled" : ""} style="--c:${n.color}">
        <span class="rs-ic">${logo(n.id)}</span><span class="rs-nm"><b>${n.name}</b><small>${esc(sub)}</small></span>
        <span class="rs-side">${on ? icon("check") : ""}${on && n.max ? `<small class="${len > n.max ? "over" : ""}">${len}/${n.max}</small>` : ""}</span></button>`;
  }).join("");
  const can = NETS.filter((n) => !(n.media && !state.media));
  $("#rs-all").textContent = can.every((n) => state.nets.has(n.id)) ? "Desmarcar todas" : "Marcar todas";
}

function renderNotes() {
  const list = marked(), notes = [];
  for (const n of list) {
    const over = n.max ? textLen(n.id, textFor(n.id)) - n.max : 0;
    if (over > 0) notes.push(`O texto passa ${over} ${over === 1 ? "caractere" : "caracteres"} do limite do ${n.name}. <button type="button" class="link-btn small" data-each="${n.id}">Encurtar só no ${n.name}</button>`);
  }
  if (list.some((n) => n.id === "x" && connected(n)) && /https?:\/\/\S/.test(textFor("x"))) {
    notes.push(`Com link, o X cobra US$ 0,20 por este post. Sem link são US$ 0,015. <button type="button" class="link-btn small" data-each="x">Mudar o texto só no X</button>`);
  }
  $("#rs-notes").innerHTML = notes.map((t) => `<p class="rs-note small">${icon("alert")}<span>${t}</span></p>`).join("");
}

function renderTexts() {
  const list = marked(), act = document.activeElement?.dataset?.text;
  $("#rs-each").classList.toggle("hidden", !list.length);
  if (act && list.some((n) => n.id === act)) return; // não troca o campo em que a pessoa está digitando
  $("#rs-texts").innerHTML = list.map((n) => `<label>${n.name}
      <textarea rows="2" data-text="${n.id}" placeholder="Igual ao texto de cima">${esc(state.texts[n.id] || "")}</textarea></label>`).join("");
}

function renderGo() {
  const list = marked(), auto = list.filter(connected), hand = list.filter((n) => !connected(n));
  const over = auto.filter((n) => n.max && textLen(n.id, textFor(n.id)) > n.max);
  const empty = list.some((n) => !textFor(n.id)) && !state.media;
  const b = $("#rs-go");
  b.disabled = state.sending || !list.length || empty || over.length > 0;
  const names = (l) => l.map((n) => n.name).join(", ").replace(/, ([^,]*)$/, " e $1");
  b.innerHTML = state.sending ? `${icon("spinner")}Enviando`
    : `${icon("send")}${!list.length ? "Marque as redes" : auto.length ? `Postar em ${list.length === 1 ? list[0].name : `${list.length} redes`}` : `Preparar para ${list.length === 1 ? list[0].name : `${list.length} redes`}`}`;
  $("#rs-how").textContent = !list.length ? "" : empty ? "Escreva o texto ou escolha uma foto ou vídeo."
    : [auto.length ? `${names(auto)}: ${auto.length === 1 ? "sai sozinho" : "saem sozinhos"}.` : "", hand.length ? `${names(hand)}: você termina no app, com tudo pronto.` : ""].filter(Boolean).join(" ");
}

function renderForm() { renderMedia(); renderNets(); renderTexts(); renderNotes(); renderGo(); }
function renderTyping() { renderNets(); renderNotes(); renderGo(); }

// ------------------------------------------------------------------ enviar
/** Foto vira JPEG (o Instagram só aceita esse), com fundo branco no lugar da transparência. */
async function toJpeg(file) {
  let img;
  try { img = await createImageBitmap(file); } catch (_) { throw new Error("Não consegui abrir essa foto. Tente em JPG ou PNG."); }
  const f = Math.min(1, IMG_EDGE / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * f); c.height = Math.round(img.height * f);
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(img, 0, 0, c.width, c.height);
  return new Promise((ok) => c.toBlob((b) => ok(new File([b], "imagem.jpg", { type: "image/jpeg" })), "image/jpeg", 0.92));
}

function showUp(pct) {
  const el = $("#rs-up");
  el.classList.toggle("hidden", pct == null);
  if (pct != null) el.innerHTML = `<span class="small">Enviando o arquivo: ${pct}%. Deixe esta página aberta.</span><span class="rs-bar"><i style="width:${pct}%"></i></span>`;
}

async function uploadParts(file) {
  const parts = [], total = Math.ceil(file.size / CHUNK);
  showUp(0);
  for (let i = 0; i < total; i++) {
    const content = await blobToB64(file.slice(i * CHUNK, (i + 1) * CHUNK));
    for (let attempt = 0; ; attempt++) {
      try {
        parts.push((await gh("/git/blobs", { method: "POST", body: JSON.stringify({ content, encoding: "base64" }) })).sha);
        break;
      } catch (e) {
        if (attempt >= 4 || e.status === 401 || (e.status === 403 && !/rate|abuse|secondary/i.test(e.message))) throw e;
        await sleep(2000 * (attempt + 1) + (e.status === 403 ? 60000 : 0));
      }
    }
    showUp(Math.round((100 * (i + 1)) / total));
  }
  return parts;
}

async function send() {
  const list = marked();
  if (state.sending || !list.length) return;
  state.sending = true;
  renderGo();
  const id = newId(), m = state.media, now = new Date().toISOString();
  try {
    let media = null, file = null;
    if (m?.src) media = { kind: "video", status: "new", name: m.name, src: m.src, still: m.still || null };
    else if (m) {
      file = m.kind === "image" ? await toJpeg(m.file) : m.file;
      media = { kind: m.kind, status: "new", name: m.name, parts: await uploadParts(file) };
    }
    const item = {
      id, created_at: now, text: mainText(), media,
      texts: Object.fromEntries(list.filter((n) => state.texts[n.id]?.trim()).map((n) => [n.id, state.texts[n.id].trim()])),
      nets: Object.fromEntries(list.map((n) => [n.id, connected(n) ? { mode: "auto", status: "new", at: now } : { mode: "manual", status: "todo", at: now }])),
    };
    const work = media || list.some(connected);
    await mutate((d) => { if (!d.items.some((p) => p.id === id)) d.items.push(item); }, `novo post ${id}${work ? "" : " [skip ci]"}`);
    if (file) state.files.set(id, file);
    dropFile();
    $("#rs-text").value = "";
    state.texts = {};
    $("#rs-each").open = false;
    saveText();
    renderList();
    $("#list").scrollIntoView({ block: "start", behavior: "smooth" });
    toast(list.some(connected) ? "Post enviado. Acompanhe embaixo." : "Tudo pronto. Termine em cada app, na lista embaixo.");
    poll();
  } catch (e) {
    failToast(e, send, "O post não foi enviado");
  }
  state.sending = false;
  showUp(null);
  renderForm();
}

// ------------------------------------------------------------------ lista de posts
const waiting = (p) => p.media?.status === "new" || Object.values(p.nets).some((n) => n.mode === "auto" && ["new", "sending"].includes(n.status));
const postText = (p, id) => p.texts?.[id] || p.text || "";
const canShare = (() => {
  try { return matchMedia("(pointer: coarse)").matches && !!navigator.canShare?.({ files: [new File([""], "a.mp4", { type: "video/mp4" })] }); }
  catch (_) { return false; }
})();

/** O arquivo do post: o que está neste aparelho, ou o que o servidor já deixou pronto. */
const hasFile = (p) => !!p.media && (state.files.has(p.id) || p.media.status === "ready");
async function getFile(p) {
  if (state.files.has(p.id)) return state.files.get(p.id);
  if (state.blobs.get(p.id)?.file) return state.blobs.get(p.id).file;
  state.blobs.set(p.id, { pct: 0 });
  paintPct(p.id);
  try {
    const res = await fetch(rawUrl(p.media.file, p.media.sha));
    if (!res.ok) throw new Error("Não consegui baixar o arquivo do post. Tente de novo em instantes.");
    const total = p.media.size || 0, rd = res.body.getReader(), got = [];
    let n = 0;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      got.push(value);
      n += value.length;
      if (total) { state.blobs.get(p.id).pct = Math.min(99, Math.round((100 * n) / total)); paintPct(p.id); }
    }
    const video = p.media.kind === "video";
    const file = new File(got, `post-${p.id}.${video ? "mp4" : "jpg"}`, { type: video ? "video/mp4" : "image/jpeg" });
    state.blobs.clear(); // um vídeo por vez na memória
    state.blobs.set(p.id, { file });
    return file;
  } catch (e) {
    state.blobs.delete(p.id);
    throw e;
  }
}
function paintPct(id) {
  document.querySelectorAll(`[data-post="${CSS.escape(id)}"] [data-act="share"], [data-post="${CSS.escape(id)}"] [data-act="save"]`).forEach((b) => {
    b.disabled = true;
    b.textContent = `Baixando ${state.blobs.get(id)?.pct || 0}%`;
  });
}

function netRow(p, id, s) {
  const n = netOf(id);
  if (!n) return "";
  const b = (act, label, ic, cls = "ghost") => `<button type="button" class="${cls} small" data-act="${act}">${icon(ic)}${label}</button>`;
  let badge, btns = "", extra = "";
  if (s.status === "done") {
    badge = badgeHtml("Postado", "done", "check");
    btns = s.url ? `<a class="btn ghost small" href="${esc(s.url)}" target="_blank" rel="noopener">${icon("external")}Ver</a>` : s.mode === "manual" ? b("undone", "Desfazer", "refresh") : "";
  } else if (s.mode === "auto") {
    if (s.status === "error") {
      badge = badgeHtml("Não saiu", "error", "alert");
      btns = b("retry", "Tentar de novo", "refresh", "primary") + b("manual", "Postar pelo app", "external");
      extra = `<p class="rs-err small">${esc(s.error || "Sem detalhes.")}${/^https:\/\/github\.com\//.test(s.run_url || "") ? ` <a href="${esc(s.run_url)}" target="_blank" rel="noopener">Ver o log</a>` : ""}</p>`;
    } else badge = badgeHtml(s.status === "sending" ? "Postando" : p.media?.status === "new" ? "Preparando o arquivo" : "Na fila", "busy", "spinner");
  } else {
    badge = badgeHtml("Falta você postar", "draft", "clock");
    const wait = p.media && !hasFile(p);
    const main = !p.media ? "" : wait ? (p.media.status === "new" ? `<button type="button" class="small" disabled>${icon("spinner")}Preparando o arquivo</button>` : "")
      : canShare ? b("share", state.blobs.get(p.id)?.file ? "Compartilhar agora" : "Compartilhar", "share", "primary") : b("save", p.media.kind === "video" ? "Baixar vídeo" : "Baixar foto", "download", "primary");
    btns = `${main}${postText(p, id) ? b("copy", "Copiar texto", "copy") : ""}<a class="btn ${p.media ? "ghost" : "primary"} small" href="${esc(n.compose(postText(p, id)))}" target="_blank" rel="noopener">${icon("external")}Abrir ${n.name}</a>${b("done", "Já postei", "check")}`;
  }
  return `<li class="rs-row" data-net="${id}"><span class="rs-ic" style="--c:${n.color}">${logo(id)}</span><b>${n.name}</b>${badge}<div class="rs-btns">${btns}</div>${extra}</li>`;
}

function postHtml(p) {
  const m = p.media, local = state.files.get(p.id);
  let pic = "";
  if (m) {
    const src = m.still ? rawUrl(m.still) : m.kind === "image" && m.status === "ready" ? rawUrl(m.file, m.sha) : m.kind === "image" && local ? (local._url ||= URL.createObjectURL(local)) : "";
    pic = `<span class="rs-still">${src ? `<img src="${esc(src)}" alt="" loading="lazy">` : icon(m.kind === "video" ? "film" : "image")}</span>`;
  }
  const left = Object.values(p.nets).filter((s) => s.status !== "done").length;
  return `<article class="card rs-post" data-post="${esc(p.id)}">
      <div class="rs-top">${pic}<div><p class="clamp rs-txt">${esc(p.text || m?.name || "")}</p>
        <p class="muted small">${timeHtml(p.created_at, fmtAgo(p.created_at))}${left ? "" : ", postado em todas"}</p></div>
        <button type="button" class="ghost small icon-only" data-act="remove" aria-label="Tirar da lista" title="Tirar da lista">${icon("trash")}</button></div>
      ${m?.status === "error" ? `<p class="rs-err small">O arquivo não ficou pronto: ${esc(m.error)} <button type="button" class="link-btn small" data-act="media">Tentar de novo</button></p>` : ""}
      ${m?.status === "expired" && left && !local ? `<p class="muted small">O arquivo ficou guardado por 14 dias e já foi apagado.</p>` : ""}
      <ul class="rs-rows">${NETS.filter((n) => p.nets[n.id]).map((n) => netRow(p, n.id, p.nets[n.id])).join("")}</ul></article>`;
}

function renderList() {
  const items = [...state.data.items].reverse();
  $("#list").classList.toggle("hidden", !items.length);
  $("#rs-list").innerHTML = items.slice(0, 30).map(postHtml).join("");
}

const setNet = (pid, net, fn, message) => mutate((d) => { const s = d.items.find((p) => p.id === pid)?.nets[net]; if (s) { fn(s); s.at = new Date().toISOString(); } }, message);

function saveFile(file) {
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement("a"), { href: url, download: file.name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function onAct(btn) {
  const pid = btn.closest("[data-post]").dataset.post, net = btn.closest("[data-net]")?.dataset.net, act = btn.dataset.act;
  const p = post(pid);
  if (!p) return;
  const n = net && netOf(net), text = net ? postText(p, net) : "";
  try {
    if (act === "copy") { await copyText(text); toast(`Texto copiado. Cole no ${n.name}.`); return; }
    if (act === "save") { saveFile(await getFile(p)); renderList(); return; }
    if (act === "share") {
      const ready = state.files.has(pid) || !!state.blobs.get(pid)?.file;
      if (text) copyText(text).catch(() => {});
      const file = await getFile(p);
      renderList();
      try {
        await navigator.share({ files: [file], ...(text ? { text } : {}) });
      } catch (e) {
        if (e.name === "AbortError") return;
        // O celular só abre o Compartilhar logo depois do toque; se o arquivo demorou a baixar, precisa de outro
        if (e.name === "NotAllowedError" && !ready) { toast("Arquivo pronto. Toque em Compartilhar agora."); return; }
        throw new Error("Seu navegador não abriu o Compartilhar. Use Copiar texto e Abrir.");
      }
      toast(`Texto copiado também, se o ${n.name} pedir. Quando terminar, toque em Já postei.`);
      return;
    }
    btn.disabled = true;
    if (act === "done") await setNet(pid, net, (s) => { s.status = "done"; }, `${pid} ${net} postado à mão [skip ci]`);
    else if (act === "undone") await setNet(pid, net, (s) => { s.status = "todo"; }, `${pid} ${net} desfeito [skip ci]`);
    else if (act === "manual") await setNet(pid, net, (s) => { Object.assign(s, { mode: "manual", status: "todo", error: null }); }, `${pid} ${net} à mão [skip ci]`);
    else if (act === "retry") {
      await mutate((d) => {
        const q = d.items.find((x) => x.id === pid), s = q?.nets[net];
        if (s?.status !== "error") return;
        Object.assign(s, { status: "new", error: null, try: (s.try || 0) + 1, at: new Date().toISOString() });
        if (q.media?.status === "error") q.media.status = "new";
      }, `${pid} ${net} de novo`);
      poll();
    } else if (act === "media") {
      await mutate((d) => {
        const q = d.items.find((x) => x.id === pid);
        if (q?.media?.status === "error") q.media.status = "new";
      }, `${pid} arquivo de novo`);
      poll();
    } else if (act === "remove") {
      const before = JSON.parse(JSON.stringify(p));
      await mutate((d) => { d.items = d.items.filter((x) => x.id !== pid); }, `tirar ${pid} [skip ci]`);
      const undo = () => mutate((d) => { if (!d.items.some((x) => x.id === pid)) d.items.push(before); d.items.sort((a, b) => a.created_at.localeCompare(b.created_at)); }, `desfazer ${pid}`)
        .then(() => { renderList(); poll(); }).catch((e) => failToast(e, undo));
      toast("Saiu da lista. O que já foi postado continua nas redes.", { action: { label: "Desfazer", fn: undo } });
    }
    renderList();
  } catch (e) {
    renderList();
    failToast(e, act === "share" || act === "save" ? null : () => { const again = document.querySelector(`[data-post="${CSS.escape(pid)}"] ${net ? `[data-net="${net}"] ` : ""}[data-act="${act}"]`); if (again) onAct(again); });
  }
}

// ------------------------------------------------------------------ conexões
const openConn = new Set();
function renderConn() {
  $("#rs-conn").innerHTML = NETS.map((n) => {
    const c = state.data.conexoes[n.id] || {}, st = SETUP[n.id];
    const badge = !n.api ? badgeHtml("Pelo app", "info", "external") : c.ok ? badgeHtml("Conectado", "done", "check") : c.error ? badgeHtml("Com problema", "error", "alert") : badgeHtml("Não conectado", "info", "dot");
    const head = `<span class="rs-ic" style="--c:${n.color}">${logo(n.id)}</span><b>${n.name}</b><span class="muted small rs-who">${esc(c.ok ? c.name || "" : st?.time || "")}</span>${badge}`;
    if (!n.api) return `<div class="rs-c"><div class="rs-ch">${head}</div><p class="muted small">${esc(n.why)}</p></div>`;
    return `<details class="rs-c" data-conn="${n.id}"${openConn.has(n.id) ? " open" : ""}><summary class="rs-ch">${head}${icon("down")}</summary>
        ${c.error ? `<p class="rs-err small">${esc(c.error)}</p>` : ""}
        <ol>${st.steps.map((s) => `<li>${s}</li>`).join("")}<li>Volte aqui e clique em <b>Testar conexões</b>.</li></ol>
        <a class="btn ghost small" href="https://github.com/${esc(state.repo)}/settings/secrets/actions/new" target="_blank" rel="noopener">${icon("key")}Criar um secret no GitHub</a></details>`;
  }).join("");
  const b = $("#rs-test");
  b.disabled = !!state.testing;
  b.querySelector("span").textContent = state.testing ? "Testando" : "Testar conexões";
}

async function testConn() {
  if (state.testing) return;
  state.testing = { was: state.data.testado || "", until: Date.now() + 6 * 60000 };
  renderConn();
  try {
    await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
    toast("Testando as conexões. Leva cerca de 1 minuto.");
    poll();
  } catch (e) {
    state.testing = null;
    renderConn();
    failToast(e, testConn);
  }
}
function checkTest() {
  const t = state.testing;
  if (!t) return;
  if ((state.data.testado || "") !== t.was) {
    state.testing = null;
    const on = NETS.filter(connected), bad = NETS.filter((n) => state.data.conexoes[n.id]?.error);
    toast(bad.length ? `Com problema: ${bad.map((n) => n.name).join(", ")}. Veja o motivo em Conexões.` : on.length ? `Conectado: ${on.map((n) => n.name).join(", ")}.` : "Nenhuma rede conectada ainda. Faltam os secrets.", { error: bad.length > 0 });
  } else if (Date.now() > t.until) {
    state.testing = null;
    toast("O teste está demorando. Veja em Mais, Execuções.", true);
  }
}

// ------------------------------------------------------------------ atualização
async function refresh() {
  if (state.sending) return;
  if (await loadData() || state.testing) {
    checkTest();
    cachePut("redes", state.data);
    renderList(); renderConn(); renderTyping();
  }
}
/** Enquanto houver post saindo ou teste rodando, olha de novo a cada 6 s. */
function poll() {
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    try { await refresh(); } catch (_) { /* sem internet: tenta na próxima volta */ }
    if (state.testing || state.data.items.some(waiting)) poll();
  }, 6000);
}

async function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || "";
  state.token = localStorage.getItem("yt2bili.token") || "";
  const ok = !!(state.repo && state.token);
  $("#need-token").classList.toggle("hidden", ok);
  for (const s of ["#new", "#conn"]) $(s).classList.toggle("hidden", !ok);
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  if (!ok) return;

  $("#rs-text").value = readLs(TEXT_KEY, "");
  state.data = cacheGet("redes") || state.data;
  renderForm(); renderList(); renderConn();

  $("#rs-text").addEventListener("input", () => { saveText(); renderTyping(); });
  $("#rs-texts").addEventListener("input", (e) => { state.texts[e.target.dataset.text] = e.target.value; renderTyping(); });
  $("#rs-file").addEventListener("change", (e) => { pickFile(e.target.files[0]); e.target.value = ""; });
  $("#rs-media").addEventListener("click", (e) => {
    const c = e.target.closest("[data-cut]");
    if (state.sending) return;
    if (c) pickCut(state.cuts.find((x) => x.key === c.dataset.cut));
    else if (e.target.closest("[data-drop]")) { dropFile(); renderForm(); }
    else if (e.target.closest("[data-more]")) { state.allCuts = true; renderMedia(); }
  });
  const box = $("#new");
  box.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); box.classList.add("drop"); } });
  box.addEventListener("dragleave", (e) => { if (!box.contains(e.relatedTarget)) box.classList.remove("drop"); });
  box.addEventListener("drop", (e) => { box.classList.remove("drop"); if (e.dataTransfer.files.length) { e.preventDefault(); pickFile(e.dataTransfer.files[0]); } });
  document.addEventListener("paste", (e) => { const f = [...(e.clipboardData?.files || [])][0]; if (f) { e.preventDefault(); pickFile(f); } });

  const saveNets = () => { localStorage.setItem(NETS_KEY, JSON.stringify([...state.nets])); renderTyping(); renderTexts(); };
  $("#rs-nets").addEventListener("click", (e) => {
    const b = e.target.closest("[data-net]");
    if (!b) return;
    const id = b.dataset.net;
    state.nets.has(id) ? state.nets.delete(id) : state.nets.add(id);
    saveNets();
    $(`#rs-nets [data-net="${id}"]`).focus({ preventScroll: true });
  });
  $("#rs-all").addEventListener("click", () => {
    const can = NETS.filter((n) => !(n.media && !state.media)), all = can.every((n) => state.nets.has(n.id));
    can.forEach((n) => (all ? state.nets.delete(n.id) : state.nets.add(n.id)));
    saveNets();
  });
  $("#rs-notes").addEventListener("click", (e) => {
    const b = e.target.closest("[data-each]");
    if (!b) return;
    const id = b.dataset.each;
    $("#rs-each").open = true;
    const t = $(`[data-text="${id}"]`);
    if (!t.value) { t.value = mainText(); state.texts[id] = t.value; }
    t.focus();
  });
  $("#rs-go").addEventListener("click", send);
  $("#rs-list").addEventListener("click", (e) => { const b = e.target.closest("[data-act]"); if (b) onAct(b); });
  $("#rs-test").addEventListener("click", testConn);
  $("#rs-conn").addEventListener("toggle", (e) => { const id = e.target.dataset?.conn; if (id) e.target.open ? openConn.add(id) : openConn.delete(id); }, true);
  addEventListener("beforeunload", (e) => { if (state.sending) e.preventDefault(); });

  loadCuts();
  try { await loadData(); cachePut("redes", state.data); renderList(); renderConn(); renderForm(); }
  catch (e) { failToast(e, () => location.reload()); }
  if (state.data.items.some(waiting)) poll();
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh().then(() => { if (state.data.items.some(waiting)) poll(); }).catch(() => {}); });
}
init();
