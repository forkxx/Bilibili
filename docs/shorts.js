"use strict";

// ------------------------------------------------------------------ config
const JOBS_PATH = "shorts/jobs.json";
const QUEUE_PATH = "queue/queue.json";
const WORKFLOW = "shorts.yml";
const BRANCH = "main";
const PREVIEW_W = 216; // largura da prévia 9:16 em px (altura = 384)

const JOB_STATUS = {
  new: ["Na fila", "info", "clock"],
  analyzing: ["Analisando", "busy", "spinner"],
  ready: ["Analisado", "done", "check"],
  error: ["Erro", "error", "alert"],
};
const CLIP_STATUS = {
  suggested: ["Para revisar", "draft", "pen"],
  approved: ["Na fila", "busy", "clock"],
  rendering: ["Gerando", "busy", "spinner"],
  done: ["Pronto", "done", "check"],
  rejected: ["Descartado", "info", "x"],
  error: ["Erro", "error", "alert"],
};

// Campos do corte que mudam o vídeo gerado (mesma lista do worker: RENDER_KEYS em worker/shorts.py)
const RENDER_KEYS = ["start", "end", "layout", "crop_x", "zoom", "subs", "sub_style", "sub_color", "sub_pos", "sub_font", "sub_size", "sub_upper", "frame_mode", "crop_keys", "formats", "sub_edits", "title_on"];
const FORMATS = [
  ["9:16", "Vertical 9:16", "TikTok, Reels, Shorts, Kwai"],
  ["4:5", "4:5", "feed do Instagram e Facebook"],
  ["1:1", "Quadrado 1:1", "feed e anúncios"],
  ["16:9", "Horizontal 16:9", "vídeo inteiro, com a legenda se estiver ligada"],
];
const FORMAT_ORDER = FORMATS.map((f) => f[0]);
const SUB_STYLES = [["classic", "Clássica (branca com contorno)"], ["color", "Colorida (toda na cor, com contorno)"], ["highlight", "Destaque (palavra falada colorida)"],
  ["mark", "Marcador (caixa na palavra falada)"], ["box", "Caixa colorida"], ["pop", "Salto (uma palavra por vez, grande)"],
  ["type", "Digitada (aparece conforme a fala)"], ["neon", "Neon (brilho colorido)"], ["film", "Filme (faixa escura)"]];
const SUB_PLAIN = ["classic", "film"]; // estilos que não usam a cor
const SUB_COLORS = [["#ffd43b", "amarelo"], ["#fb7299", "rosa"], ["#4cc8f5", "azul"], ["#69db7c", "verde"], ["#ff922b", "laranja"], ["#ff5252", "vermelho"], ["#b197fc", "roxo"]];
const SUB_SIZES = [["small", "Pequena"], ["medium", "Média"], ["large", "Grande"]];
const SUB_SCALE = { small: 0.8, medium: 1, large: 1.25 };
// Tamanho de cada estilo em 1080 de largura e palavras por vez (iguais a SUB_BASE e SUB_WORDS no worker)
const SUB_BASE = { classic: 76, color: 76, highlight: 84, mark: 80, box: 70, pop: 124, type: 80, neon: 80, film: 54 };
const SUB_WORDS = { pop: 1, film: 7 };
// Letras: [chave, nome, tamanho em relação à padrão]. Os arquivos são os mesmos do worker (docs/fonts e worker/fonts)
const SUB_FONTS = [["default", "Padrão", 1], ["montserrat", "Forte", 1], ["anton", "Alta", 1.3], ["bangers", "Gibi", 1.35], ["luckiest", "Divertida", 1.2]];
const SUB_POS = [["auto", "Automática"], ["high", "Em cima"], ["middle", "No meio"], ["low", "Embaixo"]];
const SUB_POS_FRAC = { high: 0.62, middle: 0.42, low: 0.25 }; // distância até a base (igual ao worker)
const FRAME_MODES = [["fixed", "Fixo (você escolhe a posição)"], ["track", "Segue a ação (automático)"], ["keys", "Por pontos (você marca no tempo)"]];
// Áreas que os botões e textos de cada app cobrem na tela 9:16 (frações; aproximadas dos guias de "zona segura")
const SAFE_ZONES = {
  tiktok: { label: "TikTok", zones: [[0, 0, 1, 0.07, "abas"], [0.86, 0.42, 0.14, 0.44, "botões"], [0, 0.76, 1, 0.24, "nome, descrição e música"]] },
  reels: { label: "Reels", zones: [[0.86, 0.5, 0.14, 0.4, "botões"], [0, 0.73, 1, 0.27, "nome e descrição"]] },
  shorts: { label: "Shorts", zones: [[0.86, 0.45, 0.14, 0.43, "botões"], [0, 0.78, 1, 0.22, "título e canal"]] },
};

const $ = (s, el = document) => el.querySelector(s);
const state = { repo: "", token: "", data: { items: [] }, sha: null, edits: {}, playing: null, open: {}, camEdits: {}, camTry: {}, kt: {}, hear: {}, editing: {}, watch: {}, wpick: {}, rejIn: null, moreRejected: 0, panel: null, showReviewed: false,
  safe: localStorage.getItem("yt2bili.safe") || "", twitchEdit: null, topOpen: null, topIdx: null,
  sel: null, picked: new Set(), minScore: Number(localStorage.getItem("vitrine.cortesNota")) || 82 }; // sel: vídeo aberto ao lado da lista ("top", "saved", "approved" e "rejected" juntam todos os vídeos)

// ------------------------------------------------------------------ formatos, legenda e enquadramento
const clipFormats = (c) => FORMAT_ORDER.filter((f) => (c.formats || []).includes(f)).length
  ? FORMAT_ORDER.filter((f) => (c.formats || []).includes(f)) : ["9:16"];

/** Valor "normal" de um campo, para não acusar mudança entre "não definido" e o padrão. */
function renderVal(c, k) {
  const v = c?.[k];
  switch (k) {
    case "formats": return clipFormats(c || {}).join(",");
    case "sub_style": return v || "classic";
    case "sub_color": return v || SUB_COLORS[0][0];
    case "sub_pos": return v || "auto";
    case "sub_font": return v || "default";
    case "sub_size": return v || "medium";
    case "sub_upper": return v !== false;
    case "frame_mode": return v || "fixed";
    case "crop_keys": return (c?.frame_mode === "keys") ? JSON.stringify(v || []) : "";
    case "sub_edits": return c?.subs && v?.length ? JSON.stringify(v) : "";
    case "title_on": return v ? `t:${c.title || ""}` : ""; // o título só muda o vídeo quando aparece na tela
    case "crop_x": return v ?? 0.5;
    case "zoom": return v ?? 1;
    default: return v ?? null;
  }
}

/** Arquivos prontos do corte, por formato (cortes antigos só têm file_url, que é o 9:16). */
function clipFiles(c) {
  if (c.files && Object.keys(c.files).length) return FORMAT_ORDER.filter((f) => c.files[f]?.url).map((f) => [f, c.files[f]]);
  return c.file_url ? [[c.file_format || "9:16", { url: c.file_url, size: c.file_size }]] : [];
}

const originalsOf = (job) => (job?.clips || []).filter((c) => c.status === "done" && c.original?.status === "done" && c.original.url).map((c) => c.original.url);

/** Fração da largura do vídeo original que aparece no 9:16 (mesma conta de window_frac no worker). */
function windowFrac(job, c) {
  const ar = frameAr(job), cam = camOf(job);
  if (c.layout === "cam" && cam) return Math.min(1, (1080 / (1920 * (1 - camTopShare(cam)))) / ar);
  if (c.layout === "crop" || c.layout === "cam") return Math.min(1, (9 / 16) / ar);
  return Math.min(1, 1 / Math.min(2.5, Math.max(1, Number(c.zoom || 1))));
}

const sortKeys = (keys) => [...(keys || [])].map(([t, x]) => [Number(t), Number(x)]).sort((a, b) => a[0] - b[0]);

/** Posição (0–1) no tempo t do corte: em "por pontos", reta entre os pontos marcados; senão crop_x. */
function cropAt(c, t) {
  const keys = sortKeys(c.crop_keys);
  if (c.frame_mode !== "keys" || !keys.length) return Number(c.crop_x ?? 0.5);
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    if (t <= keys[i][0]) {
      const [t0, x0] = keys[i - 1], [t1, x1] = keys[i];
      return x0 + (x1 - x0) * ((t - t0) / Math.max(0.01, t1 - t0));
    }
  }
  return keys.at(-1)[1];
}

const HUD = 0.175; // placares e barra de recursos ficam no alto do jogo (igual ao worker)
/** Logo abaixo do placar, em fração da altura contada do topo (mesma conta de under_hud no worker). */
function underHud(job, c) {
  const cam = camOf(job), top = c.layout === "cam" && cam ? camTopShare(cam) : 0;
  return top + (1 - top) * HUD;
}

/** Onde fica a legenda: {y, top}, fração da altura; `top` conta do topo, e a segunda linha entra embaixo (subs_place no worker). */
function subPlace(job, c) {
  if (SUB_POS_FRAC[c.sub_pos]) return { y: SUB_POS_FRAC[c.sub_pos], top: false };
  if (c.layout === "crop" || (c.layout === "cam" && !camOf(job))) return { y: 0.27, top: false };
  if (c.layout === "cam") return { y: underHud(job, c), top: true };
  const zoom = Math.min(2.5, Math.max(1, Number(c.zoom || 1)));
  const videoBottom = (1920 + 1080 * 9 / 16 * zoom) / 2;
  return { y: Math.max(0.17, 1 - (videoBottom + 120) / 1920), top: false };
}

/** Onde o título aparece nos 3 primeiros segundos, contado do topo (title_top no worker). */
const titleTop = (job, c) => (c.subs && (subPlace(job, c).top || c.sub_pos === "high") ? 0.64 : underHud(job, c));

/** Zonas largas (texto do app) que a legenda invade no app escolhido. */
function subCovered(job, c, app) {
  const z = SAFE_ZONES[app];
  if (!z || !c.subs) return null;
  const p = subPlace(job, c);
  const y1 = p.top ? p.y + 0.075 : 1 - p.y, y0 = y1 - 0.075; // a legenda ocupa ~7% da altura acima da margem
  return z.zones.find(([, zy, zw, zh]) => zw >= 0.5 && y0 < zy + zh && y1 > zy) || null;
}

// ------------------------------------------------------------------ câmera (webcam)
/** Área da câmera em uso: a que você está marcando agora, senão a salva no vídeo. */
const camOf = (job) => state.camEdits[job.id] || job.cam || null;
const frameAr = (job) => Number(job.frame_ar) || 16 / 9;
function frameUrl(job) {
  if (!job.frame) return "";
  return `https://raw.githubusercontent.com/${state.repo}/${BRANCH}/${job.frame}?v=${encodeURIComponent(job.cam_at || "")}`;
}
/** Mesma conta do worker (cam_top_height): faixa da câmera entre 28% e 45% da altura. */
function camTopShare(cam) {
  const ar = Number(cam?.ar) || 1.5;
  return Math.min(0.45, Math.max(0.28, (1080 / ar) / 1920));
}
const sameCam = (a, b) => ["x", "y", "w", "h"].every((k) => Math.abs((a?.[k] ?? -1) - (b?.[k] ?? -1)) < 0.0005);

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

/** Número do VOD da Twitch (twitch.tv/videos/123, m.twitch.tv/videos/123, twitch.tv/canal/v/123). */
function twitchVodId(url) {
  try {
    const u = new URL(String(url).trim());
    if (!/(^|\.)twitch\.tv$/.test(u.hostname)) return null;
    const m = u.pathname.match(/^\/(?:videos|[^/]+\/v(?:ideo)?)\/v?(\d+)/);
    if (m) return m[1];
    if (u.hostname === "player.twitch.tv" && /^v?\d+$/.test(u.searchParams.get("video") || "")) return u.searchParams.get("video").replace(/^v/, "");
  } catch (_) { /* inválido */ }
  return null;
}

const isTwitch = (job) => job.yt?.source === "twitch" || !!twitchVodId(job.url);

/** Miniatura do vídeo: a da Twitch vem do worker (yt.thumb); a do YouTube sai do id. */
function thumbOf(job, size = "hqdefault") {
  if (isTwitch(job)) return job.yt?.thumb || "";
  const vid = job.yt?.id || youtubeId(job.url);
  return vid ? `https://i.ytimg.com/vi/${vid}/${size}.jpg` : "";
}

/** Player do trecho: YouTube com início e fim; Twitch só aceita o início (e exige o domínio do site em "parent"). */
function embedSrc(job, c) {
  if (isTwitch(job)) {
    const t = Math.floor(c.start), h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    const host = location.hostname || "localhost";
    return `https://player.twitch.tv/?video=v${twitchVodId(job.url)}&parent=${encodeURIComponent(host)}&time=${h}h${m}m${s}s&autoplay=true`;
  }
  const vid = job.yt?.id || youtubeId(job.url);
  return `https://www.youtube-nocookie.com/embed/${vid}?start=${Math.floor(c.start)}&end=${Math.ceil(c.end)}&autoplay=1&rel=0&playsinline=1`;
}

function fmtT(sec) {
  sec = Math.max(0, Number(sec) || 0);
  const whole = Math.floor(sec);
  const frac = Math.round((sec - whole) * 10);
  const h = Math.floor(whole / 3600), m = Math.floor((whole % 3600) / 60), s = whole % 60;
  const ss = String(s).padStart(2, "0") + (frac ? `.${frac}` : "");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** "1:23", "1:02:03", "83" ou "83.5" -> segundos */
function parseT(text) {
  const parts = String(text).trim().replace(",", ".").split(":").map(Number);
  if (!parts.length || parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/** Falta revisar: sugerido e ainda não salvo para depois. Salvo: você guardou para editar e gerar mais tarde. */
const isWaiting = (c) => c.status === "suggested" && !c.saved_at;
const isSaved = (c) => c.status === "suggested" && !!c.saved_at;
const clipStatus = (c) => (isSaved(c) ? ["Salvo", "ready", "check"] : CLIP_STATUS[c.status] || [c.status, "draft", "dot"]);

const clipKey = (jobId, clipId) => `${jobId}/${clipId}`;

/** Corte com as edições ainda não salvas aplicadas */
function view(job, clip) {
  return { ...clip, ...(state.edits[clipKey(job.id, clip.id)] || {}) };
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

async function loadJobs() {
  try {
    const f = await gh(`/contents/${JOBS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const changed = f.sha !== state.sha, before = state.data;
    state.data = JSON.parse(b64decodeUtf8(f.content));
    state.data.items ||= [];
    if (changed) noticeDone(before, state.data);
    state.sha = f.sha;
    cachePut("cortes", state.data);
    state.data = outbox.apply(state.data);
    return changed;
  } catch (e) {
    if (e.status !== 404) throw e;
    state.data = { items: [] };
    const changed = state.sha !== "";
    state.sha = "";
    return changed;
  }
}

const outbox = makeOutbox("cortes"); // mudanças feitas sem internet

/** Grava uma mudança. Sem internet, guarda neste aparelho e manda quando a conexão voltar. */
async function mutate(fn, message) {
  const before = structuredClone(state.data);
  try {
    await mutateNow(fn, message);
  } catch (e) {
    if (!isOffline(e) || !before.items.length) throw e;
    const after = structuredClone(before);
    fn(after);
    outbox.add(before, after, message);
    state.data = after;
    render();
    setTimeout(() => toast(OUTBOX_MSG), 30); // por cima do aviso de quem chamou
  }
}

async function flushOutbox() {
  if (!outbox.size() || state.flushing) return;
  state.flushing = true;
  try {
    const r = await outbox.flush(mutateNow);
    if (r) toast(`${r.sent === 1 ? "A mudança feita" : `As ${r.sent} mudanças feitas`} sem internet já ${r.sent === 1 ? "foi enviada" : "foram enviadas"}.`);
  } finally { state.flushing = false; }
}

/** Lê a versão mais nova, aplica `fn` e grava. Repete em caso de conflito. */
async function mutateNow(fn, message) {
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

async function loadQueueVideos() {
  try {
    const [f, sent] = await Promise.all([gh(`/contents/${QUEUE_PATH}?ref=${BRANCH}`), readSent(gh, BRANCH)]);
    const items = joinQueue({ items: JSON.parse(b64decodeUtf8(f.content)).items || [] }, sent.data).items;
    $("#queue-videos").innerHTML = [...items].reverse()
      .map((i) => `<option value="${esc(i.url)}">${esc(i.yt?.title || i.title || i.url)}</option>`).join("");
  } catch (_) { /* sem fila */ }
}

async function loadRuns() {
  if (!$("#runs")) return; // a linha "Últimas execuções" saiu da página
  try {
    const data = await gh(`/actions/workflows/${WORKFLOW}/runs?per_page=3`);
    const runs = data.workflow_runs || [];
    if (!runs.length) { $("#runs").textContent = "Nenhuma execução ainda."; return; }
    const label = (r) => r.status === "completed" ? (r.conclusion === "success" ? "ok" : r.conclusion === "cancelled" ? "cancelada" : "falhou") :
      r.status === "in_progress" ? "rodando agora" : "na fila do GitHub";
    $("#runs").innerHTML = "Últimas execuções: " + runs.map((r) =>
      `<a href="${esc(r.html_url)}" target="_blank" rel="noopener">${timeHtml(r.created_at, fmtAgo(r.created_at))} · ${esc(label(r))}</a>`).join(" · ");
  } catch (_) {
    $("#runs").textContent = "";
  }
}

// ------------------------------------------------------------------ render
function curveSvg(job) {
  const curve = job.curve || [];
  const dur = job.yt?.duration;
  if (!curve.length || !dur) return "";
  const w = 600, h = 56;
  const pts = curve.map((v, i) => `${((i + 0.5) / curve.length * w).toFixed(1)},${(h - (v / 100) * (h - 4)).toFixed(1)}`).join(" ");
  const marks = (job.clips || []).filter((c) => c.status !== "rejected").map((c) => {
    const x = (c.start / dur) * w, cw = Math.max(5, ((c.end - c.start) / dur) * w);
    const cls = CLIP_STATUS[c.status]?.[1] || "draft";
    return `<rect class="mark ${cls}" x="${x.toFixed(1)}" y="0" width="${cw.toFixed(1)}" height="${h}"><title>${fmtT(c.start)}–${fmtT(c.end)}</title></rect>`;
  }).join("");
  const used = new Set((job.clips || []).filter((c) => c.status !== "rejected").map((c) => CLIP_STATUS[c.status]?.[1] || "draft"));
  const chat = job.chat_curve || [];
  const chatPts = chat.length ? chat.map((v, i) => `${((i + 0.5) / chat.length * w).toFixed(1)},${(h - (v / 100) * (h - 4)).toFixed(1)}`).join(" ") : "";
  const key = [["draft", "para revisar"], ["busy", "gerando"], ["done", "pronto"], ["error", "erro"]]
    .filter(([k]) => used.has(k)).map(([k, l]) => `<span><i class="sw ${k}"></i>${l}</span>`).join("")
    + (chatPts ? `<span><i class="ln"></i>interesse geral</span><span><i class="ln chat"></i>chat da live${job.chat_total ? ` (${Number(job.chat_total).toLocaleString("pt-BR")} mensagens)` : ""}</span>` : "");
  return `<svg class="curve" data-curve viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img"
      aria-label="Gráfico de interesse ao longo do vídeo, com os cortes marcados">${marks}
    ${chatPts ? `<polyline class="chat" points="${chatPts}" />` : ""}<polyline points="${pts}" /></svg>
    <div class="row space muted small"><span>0:00</span><span>${onAir(job) ? "Toque num pico para ouvir e criar um corte" : "Interesse ao longo do vídeo"}</span><span>${fmtT(dur)}</span></div>
    ${key ? `<div class="curve-key small" aria-label="Legenda">${key}</div>` : ""}`;
}

/** Prévia do vídeo vertical. `mini`: menor e só com imagem, para ficar ao lado do player em "Tocar os cortes". */
function previewBox(job, c, mini = 0) {
  const thumb = stillUrl(c) || thumbOf(job);
  const W = mini || PREVIEW_W, H = Math.round(W * 16 / 9);
  const key = clipKey(job.id, c.id);
  const cx = cropAt(c, state.kt[key] || 0);
  const playing = !mini && state.playing === key;
  let inner;
  const src = playing ? embedSrc(job, state.hear[key] ? { ...c, start: state.hear[key] } : c) : "";
  const media = (style) => playing
    ? `<iframe src="${esc(src)}" style="${style}" allow="autoplay; encrypted-media" allowfullscreen></iframe>`
    : `<img src="${esc(thumb)}" style="${style}" alt="">`;
  const cam = camOf(job);
  if (c.layout === "cam" && cam) {
    // Câmera em cima (recorte da webcam) e gameplay em tela cheia embaixo
    const far = frameAr(job);
    const img = stillUrl(c) || frameUrl(job) || thumbOf(job, "mqdefault");
    const topP = Math.round(H * camTopShare(cam)), botP = H - topP;
    const s1 = Math.max(W / cam.w, (topP * far) / cam.h);
    const t = { w: s1, h: s1 / far, l: -cam.x * s1 - (cam.w * s1 - W) / 2, t: -cam.y * (s1 / far) - ((cam.h * s1) / far - topP) / 2 };
    const s2 = Math.max(W, botP * far);
    const b = { w: s2, h: s2 / far, l: -(s2 - W) * cx, t: -(s2 / far - botP) / 2 };
    const geo = (g) => `position:absolute;left:${g.l.toFixed(0)}px;top:${g.t.toFixed(0)}px;width:${g.w.toFixed(0)}px;height:${g.h.toFixed(0)}px`;
    const part = (g, muted) => playing
      ? `<iframe src="${esc(src + (muted ? (isTwitch(job) ? "&muted=true" : "&mute=1") : ""))}" style="${geo(g)}" allow="autoplay; encrypted-media"></iframe>`
      : `<img src="${esc(img)}" style="${geo(g)};object-fit:fill" alt="">`;
    inner = `<div class="pv-top" style="height:${topP}px">${part(t, true)}</div>
      <div class="pv-bot" style="top:${topP}px;height:${botP}px">${part(b, false)}</div>`;
  } else if (c.layout === "crop" || c.layout === "cam") {
    const fw = H * 16 / 9;
    inner = media(`position:absolute;top:0;height:${H}px;width:${fw.toFixed(0)}px;left:${(-(fw - W) * cx).toFixed(0)}px`);
  } else {
    const zoom = Math.min(2.5, Math.max(1, Number(c.zoom || 1)));
    const fw = W * zoom, fh = fw * 9 / 16;
    inner = `<img class="bg" src="${esc(thumb)}" alt="">` +
      media(`position:absolute;width:${fw.toFixed(0)}px;height:${fh.toFixed(0)}px;top:${((H - fh) / 2).toFixed(0)}px;left:${(-(fw - W) * cx).toFixed(0)}px`);
  }
  const sub = (c.subs ? subPreview(job, c, W / PREVIEW_W) : "") + (c.title_on && c.title ? `<div class="pv-title" style="top:${(titleTop(job, c) * 100).toFixed(1)}%;font-size:${(12.4 * W / PREVIEW_W).toFixed(1)}px"><span>${esc(c.title)}</span></div>` : "");
  return `<div class="preview${mini ? " mini" : ""}" style="width:${W}px;height:${H}px">${inner}${playing ? "" : sub}${mini ? "" : safeOverlay(job, c)}
    ${playing || mini ? "" : `<button class="play" data-act="play" title="Ver o trecho" aria-label="Ver o trecho ${isTwitch(job) ? "na Twitch" : "no YouTube"}">${icon("play")}</button>`}</div>`;
}

/** Legenda no estilo, cor e altura escolhidos, com a primeira fala do corte (ou "LEGENDA AQUI" enquanto ela não carrega). */
function subPreview(job, c, scale = 1) {
  const p = subPlace(job, c), style = c.sub_style || "classic";
  const said = phrasesOf(job, c)?.[0]?.shown, size = subEm(c) * PREVIEW_W / 1080 * scale * subFit(c, said);
  return `<div class="subline st-${esc(style)} sf-${esc(c.sub_font || "default")}" style="--sc:${esc(c.sub_color || SUB_COLORS[0][0])};${p.top ? "top" : "bottom"}:${(p.y * 100).toFixed(1)}%;${p.top ? "bottom" : "top"}:auto;font-size:${size.toFixed(1)}px">${subText(c, said)}</div>`;
}
/** Corpo da letra em 1080 de largura (o worker converte para a medida do libass: 1,164 é a altura da letra padrão). */
const subEm = (c) => (SUB_BASE[c.sub_style] || SUB_BASE.classic) / 1.164 * (SUB_SCALE[c.sub_size] || 1) * (SUB_FONTS.find((f) => f[0] === c.sub_font)?.[2] || 1);
/** "Salto" com palavra comprida: encolhe para caber na tela, como no vídeo. */
function subFit(c, phrase) {
  if (c.sub_style !== "pop") return 1;
  const wide = { anton: 0.49, bangers: 0.44, luckiest: 0.6 }[c.sub_font] || 0.78;
  return Math.min(1, 980 / ((phrase || "Legenda").split(" ")[0].length * subEm(c) * wide));
}
/** Letra escura ou branca, a que se lê melhor em cima da cor (ink_on no worker). */
function inkOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * r + 0.587 * g + 0.114 * b > 110 ? "#101010" : "#fff";
}
/** As palavras que estão na tela quando a de número `at` é falada, no estilo escolhido. */
function subText(c, phrase, at = 0) {
  const raw = c.sub_color || SUB_COLORS[0][0], color = esc(raw), style = c.sub_style || "classic", per = SUB_WORDS[style] || 4;
  const all = (phrase || "Legenda aqui").split(" "), from = Math.floor(Math.min(at, all.length - 1) / per) * per, on = Math.min(at, all.length - 1) - from;
  const words = all.slice(from, from + per).map((w) => esc(style === "film" || c.sub_upper === false ? w : w.toUpperCase()));
  const box = (t) => `<span class="box" style="background:${color};color:${inkOn(raw)}">${t}</span>`;
  const each = (fn) => words.map((w, i) => (i === on ? fn(w) : w)).join(" ");
  if (style === "highlight") return each((w) => `<span style="color:${color}">${w}</span>`);
  if (style === "mark") return each(box);
  if (style === "type") return words.map((w, i) => (i === on ? `<span style="color:${color}">${w}</span>` : i > on ? `<span class="later">${w}</span>` : w)).join(" ");
  if (style === "box") return box(words.join(" "));
  if (style === "film") return `<span class="film-bg">${words.join(" ")}</span>`;
  return words.join(" ");
}

/** Áreas cobertas pelos botões e textos do app escolhido, por cima da prévia. */
function safeOverlay(job, c) {
  const z = SAFE_ZONES[state.safe];
  if (!z) return "";
  const hit = subCovered(job, c, state.safe);
  return `<div class="safe" aria-hidden="true">${z.zones.map(([x, y, w, h, t]) =>
    `<div class="zone${hit && hit[4] === t ? " hit" : ""}" style="left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%"><span>${esc(t)}</span></div>`).join("")}</div>`;
}

/** Botões "Ver áreas cobertas" e o aviso quando a legenda cai embaixo do texto do app. */
function safeHtml(job, c) {
  const btns = [["", "Nada"], ...Object.entries(SAFE_ZONES).map(([k, v]) => [k, v.label])].map(([k, l]) =>
    `<button type="button" class="seg${state.safe === k ? " on" : ""}" data-act="safe" data-app="${k}" aria-pressed="${state.safe === k}">${l}</button>`).join("");
  const hit = subCovered(job, c, state.safe);
  return `<div class="safe-ctl"><span class="muted small">Ver o que o app cobre:</span><div class="segs" role="group" aria-label="Ver áreas cobertas pelo app">${btns}</div></div>
    ${hit ? `<p class="safe-warn small">${icon("alert")}No ${esc(SAFE_ZONES[state.safe].label)} a legenda fica embaixo do ${esc(hit[4])}.
      <button type="button" class="ghost small" data-act="sub-up" ${["approved", "rendering"].includes(c.status) ? "disabled" : ""}>Subir a legenda</button></p>` : ""}`;
}

/** Texto pronto para colar no TikTok, Reels, Kwai ou Shorts. */
function captionFor(job, clip) {
  let title = (clip.title || "").trim();
  if (/^Corte( manual)? [\d:]+$/.test(title)) title = "";
  return [title || job.yt?.title || "", `Vídeo completo: ${job.url}`].filter(Boolean).join("\n\n");
}

/** Corte original: o trecho horizontal do vídeo, sem recorte nem legenda (o worker gera junto com o editado). */
function originalHtml(job, c) {
  const o = c.original || {};
  if (o.status === "pending") return `<p class="muted small">${icon("spinner")} ${esc(o.step || "Preparando o corte original…")}</p>`;
  const left = vodDaysLeft(job);
  if (left != null && left <= 0) return `<p class="muted small">Sem o original: o VOD já saiu da Twitch.</p>`;
  return `${o.status === "error" ? errorHtml(`Original: ${o.error || ""}`, o.run_url) : ""}
    <button class="ghost small" data-act="original" title="Horizontal, sem recorte nem legenda">${icon(o.status === "error" ? "refresh" : "download")}${o.status === "error" ? "Tentar o original de novo" : "Preparar original"}</button>`;
}


const CAM_STATUS = {
  pending: "Na fila para procurar a câmera…",
  detecting: "Procurando a câmera no vídeo…",
  none: "Não encontrei uma webcam no vídeo. Se houver, marque a área na imagem.",
  error: "Não consegui procurar a câmera.",
};

/** Marcar a área da webcam (vale para todos os cortes do vídeo). */
function camEditor(job, busy) {
  const cam = camOf(job);
  const edited = !!state.camEdits[job.id];
  const frame = frameUrl(job);
  const st = job.cam_status;
  let status = CAM_STATUS[st] || "";
  if (st === "done" && job.cam) status = job.cam_source === "manual" ? "Área marcada por você." : job.cam_ok ? "Câmera confirmada por você." : "Câmera encontrada automaticamente. Confira o recorte.";
  if (st === "error" && job.cam_error) status += ` ${job.cam_error}`;
  if (st === "pending" && job.cam_error) status = job.cam_error;
  const searching = ["pending", "detecting"].includes(st);
  const pct = (v) => `${(v * 100).toFixed(2)}%`;
  return `<div class="cam-edit">${camAsk(job)}
      <p class="small"><b>Área da câmera</b> <span class="muted">(vale para todos os cortes deste vídeo)</span><br><span class="muted">${esc(status)}</span></p>
      ${frame ? `<div class="cam-pick${busy ? " disabled" : ""}" data-camjob="${esc(job.id)}" style="aspect-ratio:${frameAr(job)}">
          <img src="${esc(frame)}" alt="Frame do vídeo" draggable="false">
          ${cam ? `<div class="cam-rect" style="left:${pct(cam.x)};top:${pct(cam.y)};width:${pct(cam.w)};height:${pct(cam.h)}"></div>` : ""}
        </div>
        <p class="muted small">Arraste sobre a imagem para marcar só a câmera, sem a moldura.</p>` : ""}
      <div class="row wrap">
        ${edited ? `<button class="primary small" data-act="save-cam">${icon("check")}Salvar área da câmera</button>
          <button class="ghost small" data-act="discard-cam">Desfazer</button>` : ""}
        ${!edited && job.cam_auto && job.cam_source === "manual" ? `<button class="ghost small" data-act="cam-auto">Usar a detecção automática</button>` : ""}
        ${!searching ? `<button class="ghost small" data-act="cam-detect">${icon("refresh")}${job.frame ? "Procurar de novo" : "Procurar minha câmera"}</button>` : ""}
      </div>
    </div>`;
}

// ------------------------------------------------------------------ régua do corte (arrastar início e fim)
/** Janela da régua: o corte com uma folga dos dois lados, dentro do vídeo. */
function rulerWindow(c, dur) {
  const len = Math.max(1, c.end - c.start);
  const pad = Math.max(15, len * 0.6);
  return [Math.max(0, Math.floor(c.start - pad)), Math.min(dur, Math.ceil(c.end + pad))];
}

function lenText(len, opt) {
  const bad = opt && (len < opt.min || len > opt.max);
  return [`duração ${Math.round(len)} s${bad ? ` (limite ${opt.min}–${opt.max} s)` : ""}`, bad];
}

function rulerHtml(job, c, busy) {
  const dur = job.yt?.duration;
  if (!dur || !(c.end > c.start)) return "";
  const [w0, w1] = rulerWindow(c, dur);
  const curve = job.curve || [];
  const n = 120, W = 1000, H = 70;
  let pts = "";
  if (curve.length) {
    const at = (t) => {
      const x = Math.min(curve.length - 1, Math.max(0, (t / dur) * curve.length - 0.5));
      const i = Math.floor(x), f = x - i;
      return (curve[i] ?? 0) * (1 - f) + (curve[Math.min(curve.length - 1, i + 1)] ?? 0) * f;
    };
    const vals = Array.from({ length: n + 1 }, (_, k) => at(w0 + (k / n) * (w1 - w0)));
    // Escala vertical da própria janela, para os picos do trecho aparecerem
    const lo = Math.min(...vals), hi = Math.max(lo + 15, Math.max(...vals));
    pts = vals.map((v, k) => `${((k / n) * W).toFixed(1)},${(H - 6 - ((v - lo) / (hi - lo)) * (H - 14)).toFixed(1)}`).join(" ");
  }
  const pct = (t) => `${(((t - w0) / (w1 - w0)) * 100).toFixed(2)}%`;
  const opt = job.options?.min && job.options?.max ? { min: job.options.min, max: job.options.max } : null;
  const [lt, bad] = lenText(c.end - c.start, opt);
  const nudge = (edge, val) => `<span class="nudge">
      <button type="button" class="ghost" data-act="nudge" data-edge="${edge}" data-d="-1" aria-label="${edge === "start" ? "Início" : "Fim"} 1 segundo antes" ${busy ? "disabled" : ""}>−1 s</button>
      <b data-rl="${edge}">${fmtT(val)}</b>
      <button type="button" class="ghost" data-act="nudge" data-edge="${edge}" data-d="1" aria-label="${edge === "start" ? "Início" : "Fim"} 1 segundo depois" ${busy ? "disabled" : ""}>+1 s</button></span>`;
  return `<div class="ruler-wrap">
      <div class="ruler${busy ? " disabled" : ""}" data-w0="${w0}" data-w1="${w1}" data-dur="${dur}" data-s="${c.start}" data-e="${c.end}"${opt ? ` data-min="${opt.min}" data-max="${opt.max}"` : ""}>
        ${pts ? `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts}" /></svg>` : ""}
        <div class="sel" data-drag="move" style="left:${pct(c.start)};width:calc(${pct(c.end)} - ${pct(c.start)})" title="Arraste para mover o corte inteiro"></div>
        <button type="button" class="h" data-drag="start" style="left:${pct(c.start)}" aria-label="Início do corte: ${fmtT(c.start)}. Setas mudam 1 segundo, com Shift 5" ${busy ? "disabled" : ""}></button>
        <button type="button" class="h" data-drag="end" style="left:${pct(c.end)}" aria-label="Fim do corte: ${fmtT(c.end)}. Setas mudam 1 segundo, com Shift 5" ${busy ? "disabled" : ""}></button>
      </div>
      <div class="ruler-scale" aria-hidden="true"><span>${fmtT(w0)}</span><span>arraste as alças roxas ou o trecho</span><span>${fmtT(w1)}</span></div>
      <div class="ruler-row">${nudge("start", c.start)}<span class="ruler-len${bad ? " bad" : ""}" data-rl="len">${lt}</span>${nudge("end", c.end)}</div>
    </div>`;
}

/** Grava o novo início/fim como edição do corte (o mesmo caminho dos campos de tempo). */
function setClipTimes(key, start, end) {
  const r = (v) => Math.round(v * 10) / 10;
  state.edits[key] = { ...(state.edits[key] || {}), start: r(start), end: r(end) };
  if (state.playing === key) state.playing = null;
  render();
}

/** O vídeo pronto foi gerado com outras opções (dá para gerar de novo com as mudanças). */
function clipStale(job, clip, c = view(job, clip)) {
  const r = clip.rendered;
  return !!(c.status === "done" && r && (RENDER_KEYS.some((k) => String(renderVal(r, k)) !== String(renderVal(c, k))) ||
    (c.layout === "cam" && !sameCam(r.cam, camOf(job)))));
}

function clipCard(job, clip) {
  const c = view(job, clip), key = clipKey(job.id, clip.id);
  const [label, cls, ic] = clipStatus(c);
  const busy = ["approved", "rendering"].includes(c.status), ready = showReady(job, c);
  return `
    <article class="clip ${ready ? "is-ready" : ""}" id="clip-${esc(key)}" data-job="${esc(job.id)}" data-clip="${esc(clip.id)}">
      <div class="clip-media">${ready ? readyHtml(job, clip, c) : `${previewBox(job, c)}${safeHtml(job, c)}`}</div>
      <div class="clip-body">
        <div class="row space">${badgeHtml(label, cls, ic)}${ready ? `<button type="button" class="ghost small" data-act="edit-on">${icon("pen")}Editar</button>` : `<span class="muted small">${c.score != null ? `nota ${c.score}` : ""}</span>`}</div>
        <h3>${esc(clipName(c))}</h3>
        <p class="muted small">${Math.round(c.end - c.start)} s · ${fmtT(c.start)} a ${fmtT(c.end)}</p>
        ${ready ? `${c.text ? `<p class="quote small">“${esc(c.text)}”</p>` : ""}${readyActs(job, c)}` : `
        <div class="chips">${[...(c.reasons || []), scoreWhy(c)].filter(Boolean).map((x) => `<span class="chip">${esc(x)}</span>`).join("")}</div>
        ${c.step ? `<p class="muted small">${esc(c.step)}${c.run_url ? ` · <a href="${esc(c.run_url)}" target="_blank" rel="noopener">log</a>` : ""}</p>` : ""}
        ${c.status === "error" ? errorHtml(c.error, c.run_url) : ""}
        ${clipTabsHtml()}<div class="cl-panel" role="tabpanel">${clipTabHtml(job, c, busy)}</div>`}
      </div>
      ${ready ? "" : clipActs(job, clip, c)}
    </article>`;
}

const opts = (list, cur) => list.map(([v, l]) => `<option value="${v}" ${cur === v ? "selected" : ""}>${esc(l)}</option>`).join("");

/** Enquadramento: modo, área do corte arrastável sobre o frame e, em "por pontos", a linha do tempo dos pontos. */
function frameHtml(job, c, busy) {
  const key = clipKey(job.id, c.id);
  const mode = c.frame_mode || "fixed";
  const win = windowFrac(job, c);
  const dis = busy ? "disabled" : "";
  const len = Math.max(0.1, c.end - c.start);
  const kt = Math.min(len, state.kt[key] || 0);
  const x = cropAt(c, kt);
  const img = stillUrl(c) || frameUrl(job) || thumbOf(job, "mqdefault");
  const pct = (v) => `${(v * 100).toFixed(2)}%`;
  const fits = win >= 0.995;
  const keys = sortKeys(c.crop_keys);
  const r = c.rendered && c.track;
  let note = "";
  if (fits) note = c.layout === "blur" ? "Com zoom 100% o vídeo inteiro já aparece. Aumente o zoom para escolher uma área." : "O vídeo inteiro já cabe no corte.";
  else if (mode === "fixed") note = "Arraste a moldura sobre a imagem para escolher o que aparece.";
  else if (mode === "track") note = "O corte acompanha onde há mais movimento (sem tremer: só muda quando a ação fica um tempo em outro lugar). Onde não houver movimento claro, fica na posição da moldura.";
  else note = "Escolha um momento na linha abaixo e arraste a moldura: cada ajuste vira um ponto. Entre os pontos o corte desliza sozinho.";
  const keyList = mode === "keys" ? `<div class="keys">
      <label class="kt-row">Momento <input type="range" data-kt min="0" max="${len.toFixed(1)}" step="0.1" value="${kt.toFixed(1)}" aria-label="Momento dentro do corte" ${dis}>
        <b data-ktv>${fmtT(kt)}</b></label>
      <div class="kt-track" aria-hidden="true">${keys.map(([t]) => `<i style="left:${pct(Math.min(1, t / len))}"></i>`).join("")}</div>
      <div class="row wrap">
        <button type="button" class="ghost small" data-act="key-add" ${dis}>${icon("plus")}Marcar ponto aqui</button>
        ${keys.map(([t, kx], i) => `<span class="key-chip"><button type="button" class="link" data-act="key-go" data-t="${t}">${fmtT(t)} · ${Math.round(kx * 100)}%</button>
          <button type="button" class="ghost icon-only" data-act="key-del" data-i="${i}" aria-label="Apagar ponto ${fmtT(t)}" ${dis}>${icon("x")}</button></span>`).join("")}
      </div>
      ${keys.length ? "" : `<p class="muted small">Nenhum ponto ainda: o corte fica na posição da moldura.</p>`}
    </div>` : "";
  return `<div class="frame-edit">
      <div class="row space wrap"><b class="small">Área que aparece</b>
        <label class="inline small">Modo <select data-f="frame_mode" ${dis || (fits ? "disabled" : "")}>${opts(FRAME_MODES, mode)}</select></label></div>
      ${img ? `<div class="crop-pick${busy || fits ? " disabled" : ""}" data-win="${win}" style="aspect-ratio:${frameAr(job)}">
          <img src="${esc(img)}" alt="Frame do vídeo" draggable="false">
          <div class="crop-win" style="left:${pct(x * (1 - win))};width:${pct(win)}"></div>
        </div>` : ""}
      <p class="muted small">${note}${r && c.track.moves ? ` Na última geração o corte mudou de posição ${c.track.moves} ${c.track.moves === 1 ? "vez" : "vezes"}.` : ""}</p>
      <div class="grid3">
        <label class="${mode === "keys" || fits ? "hidden" : ""}">${c.layout === "cam" ? "Posição do jogo" : "Posição horizontal"} <input data-f="crop_x" type="range" min="0" max="100" value="${Math.round((c.crop_x ?? 0.5) * 100)}" ${dis}></label>
        <label class="${["crop", "cam"].includes(c.layout) ? "hidden" : ""}">Zoom <input data-f="zoom" type="range" min="100" max="250" step="5" value="${Math.round((c.zoom || 1) * 100)}" ${dis}></label>
      </div>
      ${keyList}
    </div>`;
}


/** Formatos para gerar de uma vez. */
function formatsHtml(c, busy) {
  const cur = clipFormats(c);
  return `<fieldset class="fmts"><legend class="small"><b>Tamanhos do vídeo</b></legend>
      ${FORMATS.map(([f, l, d]) => `<label class="fmt"><input type="checkbox" data-fmt="${f}" ${cur.includes(f) ? "checked" : ""} ${busy ? "disabled" : ""}>
        <span><b>${esc(l)}</b><small>${esc(d)}</small></span></label>`).join("")}
    </fieldset>`;
}

/** Miniatura 9:16 de um corte na grade, com o título embaixo. */
function clipTile(job, clip, open) {
  const c = view(job, clip), key = clipKey(job.id, clip.id);
  const thumb = stillUrl(c) || thumbOf(job);
  const [label, cls, ic] = clipStatus(c);
  const pickable = ["suggested", "error"].includes(clip.status);
  const long = Math.round(c.end - c.start), name = clipName(c);
  const mark = state.edits[key] ? `<span class="t-st t-ed">Editado</span>` : isWaiting(clip) ? "" : `<span class="t-st">${badgeHtml(label, cls, ic)}</span>`;
  return `<div class="tile-w">${pickable ? `<label class="cpick" title="Marcar para gerar ou descartar junto"><input type="checkbox" data-cpick="${esc(key)}"${state.picked.has(key) ? " checked" : ""}><span class="sr-only">Marcar: ${esc(name)}</span></label>` : ""}<button type="button" class="clip-tile ${c.status === "rejected" ? "rejected" : ""}" data-open="${esc(clip.id)}" aria-expanded="${open}"
      aria-label="${esc(name)}, ${long} segundos, ${esc(label)}${c.score != null ? `, nota ${c.score}` : ""}">
      <span class="t-im">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" style="object-position:${Math.round((c.crop_x ?? 0.5) * 100)}% center"${c.still ? ` onerror="this.onerror=null;this.src='${esc(thumbOf(job))}'"` : ""}>` : ""}
      ${c.score != null ? `<span class="t-score">${esc(c.score)}</span>` : ""}${mark}<span class="t-dur">${long} s</span></span>
      <span class="t-name">${esc(name)}</span>
    </button></div>`;
}

/** Cortes em grade; o editor completo abre só para o corte escolhido. */
// ------------------------------------------------------------------ gerar ou descartar vários cortes
const pickableClips = (pairs) => pairs.filter(([, c]) => ["suggested", "error"].includes(c.status));

/** "Marcar nota 82 ou mais": marca de uma vez os cortes desta lista com a nota escolhida. */
function pickTools(pairs) {
  const list = pickableClips(pairs);
  if (list.length < 2) return "";
  const n = list.filter(([, c]) => (c.score ?? -1) >= state.minScore).length;
  return `<div class="cpick-tools"><button type="button" class="ghost small" data-cpt="score">${icon("check")}Marcar nota</button>
      <label class="inline"><input type="number" min="0" max="100" step="1" data-cpt-min value="${state.minScore}" aria-label="Nota mínima"> ou mais <span class="muted small" data-cpt-n>(${n} de ${list.length})</span></label></div>`;
}

/** Cortes da lista que está na tela: os do vídeo aberto ou o Top 10. */
function shownClips() {
  const v = M.on() ? pv.view : state.sel;
  if (v === "top") return topClips();
  if (v === "saved") return savedClips();
  if (v === "approved") return approvedClips();
  if (v === "rejected") return [];
  const job = state.data.items.find((j) => j.id === v);
  return (job?.clips || []).map((c) => [job, c]);
}
function pickedClips() {
  const out = pickableClips(state.data.items.flatMap((j) => (j.clips || []).map((c) => [j, c]))).filter(([j, c]) => state.picked.has(clipKey(j.id, c.id)));
  if (out.length < state.picked.size) state.picked = new Set(out.map(([j, c]) => clipKey(j.id, c.id))); // já saíram da lista
  return out;
}

function renderPickBar() {
  let bar = $("#cpickbar");
  const n = pickedClips().length;
  document.body.classList.toggle("has-cpick", n > 0);
  if (!n) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "cpickbar";
    bar.className = "bulk tpickbar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Cortes marcados");
    document.body.appendChild(bar);
    bar.addEventListener("click", (e) => {
      const act = e.target.closest("[data-cpb]")?.dataset.cpb;
      if (act === "clear") { state.picked.clear(); render(); } else if (act) savePicked(act);
    });
  }
  bar.innerHTML = `<p class="bulk-n"><b>${n} corte${n === 1 ? "" : "s"} marcado${n === 1 ? "" : "s"}</b><button type="button" class="link-btn small" data-cpb="clear">Desmarcar</button></p>
    <div class="bulk-btns"><button type="button" class="ghost small danger" data-cpb="rejected">${icon("trash")}Descartar</button>
      <button type="button" class="primary small" data-cpb="approved">${icon("cut")}Gerar ${n === 1 ? "o corte" : `os ${n}`}</button></div>`;
}

/** Gera ou descarta todos os marcados numa gravação só (uma execução do servidor para todos). */
async function savePicked(status) {
  const list = pickedClips();
  if (status === "approved") {
    const bad = list.map(([j, c]) => [c, validateEdits(j, c)]).find(([, e]) => e);
    if (bad) { toast(`Corte de ${fmtT(bad[0].start)}: ${bad[1]}`, true); return; }
  }
  const keys = list.map(([j, c]) => [j.id, c.id]);
  const n = keys.length;
  const was = new Map(list.map(([j, c]) => [clipKey(j.id, c.id), c.status]));
  document.querySelectorAll("#cpickbar button").forEach((b) => { b.disabled = true; });
  let done = 0;
  try {
    await mutate((d) => {
      done = 0;
      for (const [j, c] of keys) {
        const [job, cur] = findClip(d, j, c);
        if (!cur || cur.status === "rendering") continue;
        Object.assign(cur, state.edits[clipKey(j, c)] || {}, status === "approved" ? { status, error: null, step: null, next_try_at: null, yt_blocks: 0 } : { status });
        if (status === "approved" && cur.layout === "cam" && state.camEdits[j]) Object.assign(job, { cam: state.camEdits[j], cam_source: "manual", cam_ok: true, cam_status: "done" });
        done++;
      }
    }, `shorts: ${status === "approved" ? "aprovar" : "descartar"} ${n} corte(s)`);
    keys.forEach(([j, c]) => { delete state.edits[clipKey(j, c)]; if (status === "approved") delete state.camEdits[j]; });
    state.picked.clear();
    render();
    if (status === "approved") toast(`${done === 1 ? "1 corte na fila. Fica pronto" : `${done} cortes na fila. Ficam prontos`} em alguns minutos, um depois do outro.`);
    else toast(`${done === 1 ? "1 corte descartado" : `${done} cortes descartados`}.`, { action: { label: "Desfazer", fn: () => mutate((d) => {
      for (const [j, c] of keys) { const [, cur] = findClip(d, j, c); if (cur?.status === "rejected") cur.status = was.get(clipKey(j, c)); }
    }, `shorts: restaurar ${n} corte(s)`).catch((e) => toast(e.message, true)) } });
  } catch (e) { saveFailed(e, () => savePicked(status)); renderPickBar(); }
}

/** Caixinhas, "Marcar nota" e o valor da nota; devolve true quando já cuidou do clique. */
function pickClick(ev) {
  const cb = ev.target.closest("[data-cpick]");
  if (cb) {
    if (cb.checked) state.picked.add(cb.dataset.cpick); else state.picked.delete(cb.dataset.cpick);
    renderPickBar();
    return true;
  }
  if (ev.target.closest(".cpick")) return true; // o rótulo dispara o clique na caixinha em seguida
  if (ev.target.closest('[data-cpt="score"]')) {
    const list = pickableClips(shownClips()).filter(([, c]) => (c.score ?? -1) >= state.minScore);
    list.forEach(([j, c]) => state.picked.add(clipKey(j.id, c.id)));
    if (list.length) render(); else toast(`Nenhum corte desta lista tem nota ${state.minScore} ou mais.`);
    return true;
  }
  return false;
}
document.addEventListener("input", (ev) => {
  if (!ev.target.matches("[data-cpt-min]")) return;
  state.minScore = Math.min(100, Math.max(0, Number(ev.target.value) || 0));
  localStorage.setItem("vitrine.cortesNota", String(state.minScore));
  const list = pickableClips(shownClips());
  ev.target.closest("label").querySelector("[data-cpt-n]").textContent = `(${list.filter(([, c]) => (c.score ?? -1) >= state.minScore).length} de ${list.length})`;
});

function clipsHtml(job, clips) {
  if (!clips.length) return job.status === "ready" ? `<p class="muted">Nenhum corte para mostrar.</p>` : "";
  if (M.on()) return `${pickTools(clips.map((c) => [job, c]))}<div class="clip-grid">${clips.map((c) => clipTile(job, c, false)).join("")}</div>`; // a edição abre em tela cheia
  let openId = state.open[job.id];
  if (openId === undefined || (openId && !clips.some((c) => c.id === openId))) openId = clips[0].id;
  const open = clips.find((c) => c.id === openId);
  return `${pickTools(clips.map((c) => [job, c]))}<div class="clip-grid">${clips.map((c) => clipTile(job, c, c.id === openId)).join("")}</div>
    ${open ? `<div class="clip-open"><div class="clip-open-head"><span></span>
      <button type="button" class="ghost small" data-open="">Fechar</button></div>${clipCard(job, open)}</div>`
      : `<p class="muted small" style="margin-top:8px">Toque num corte para ver e editar.</p>`}`;
}

// ------------------------------------------------------------------ etapas da análise
const STAGES = [
  ["audio", "Baixar o áudio"],
  ["camera", "Procurar a sua câmera"],
  ["transcribe", "Transcrever a narração"],
  ["chat", "Baixar o chat da live"],
  ["suggest", "Escolher os melhores trechos"],
];
// Segundos de cada etapa por segundo de vídeo, até haver análises anteriores para aprender (1 h de vídeo ≈ 18 min)
const STAGE_RATIO = { audio: 0.04, camera: 0.012, transcribe: 0.24, chat: 0.03, suggest: 0.005 };

/** VOD longo: só parte do áudio é transcrita (transcribe_sec), então a transcrição se mede por ela. */
const stageBase = (j, k) => (k === "transcribe" && j.transcribe_sec) || j.yt?.duration || 0;

/** Quanto cada etapa costuma levar por segundo de vídeo, a partir das análises que já terminaram. */
function stageRatios() {
  const acc = {};
  for (const j of state.data.items) {
    const st = j.stages || [], dur = j.yt?.duration;
    if (j.status !== "ready" || !dur || st.at(-1)?.k !== "done") continue;
    for (let i = 0; i < st.length - 1; i++) {
      const sec = (Date.parse(st[i + 1].at) - Date.parse(st[i].at)) / 1000;
      if (sec >= 0) (acc[st[i].k] ||= []).push(sec / stageBase(j, st[i].k));
    }
  }
  const out = { ...STAGE_RATIO };
  for (const [k, list] of Object.entries(acc)) {
    list.sort((a, b) => a - b);
    out[k] = list[Math.floor(list.length / 2)];
  }
  return out;
}

const fmtDur = (sec) => {
  sec = Math.max(0, Math.round(sec));
  return sec >= 3600 ? `${Math.floor(sec / 3600)}:${String(Math.floor(sec / 60) % 60).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`
    : `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
};

/** Lista das etapas: feitas (com o tempo que levaram), a atual (girando, com o tempo correndo) e as que faltam. */
function stagesHtml(job) {
  const st = job.stages || [];
  if (job.status !== "analyzing" || !st.length) return "";
  const now = Date.now();
  const cur = st.at(-1);
  const seen = new Set(st.map((x) => x.k));
  const dur = job.yt?.duration;
  const ratio = stageRatios();
  // "chat" só existe em lives; aparece quando a análise chega nele
  const list = STAGES.filter(([k]) => k !== "chat" || seen.has("chat"));
  let remaining = 0, elapsedAll = (now - Date.parse(st[0].at)) / 1000;
  const rows = list.map(([k, label]) => {
    const i = st.findIndex((x) => x.k === k);
    if (i >= 0 && i < st.length - 1) {
      const sec = (Date.parse(st[i + 1].at) - Date.parse(st[i].at)) / 1000;
      return `<li class="stg done">${icon("check")}<span>${label}</span><span class="stg-t">${fmtDur(sec)}</span></li>`;
    }
    if (k === cur.k) {
      const el = (now - Date.parse(cur.at)) / 1000;
      if (dur) remaining += Math.max(0, ratio[k] * stageBase(job, k) - el);
      return `<li class="stg now" aria-current="step"><span class="spin-dot" aria-hidden="true"></span><b>${label}</b><span class="stg-t" data-since="${esc(cur.at)}">${fmtDur(el)}</span></li>`;
    }
    if (dur) remaining += ratio[k] * stageBase(job, k);
    return `<li class="stg todo"><span class="stg-o" aria-hidden="true"></span><span>${label}</span><span class="stg-t"></span></li>`;
  }).join("");
  const est = dur ? (remaining < 60 ? "falta menos de 1 min" : `faltam uns ${Math.round(remaining / 60)} min`) : "calculando o tempo…";
  const pct = dur ? Math.min(97, Math.max(3, Math.round(100 * elapsedAll / (elapsedAll + remaining)))) : 3;
  return `<div class="stages">
      <div class="row space small"><span class="muted">Analisando há <span data-since="${esc(st[0].at)}">${fmtDur(elapsedAll)}</span></span><b>${est}</b></div>
      <div class="stg-bar" role="progressbar" aria-label="Andamento da análise" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div>
      <ol class="stg-list">${rows}</ol>
    </div>`;
}

const CLIP_ORDER = { rendering: 0, approved: 1, done: 2, error: 3, suggested: 4, rejected: 5 };
const clipOrder = (c) => (isSaved(c) ? 3.5 : CLIP_ORDER[c.status] ?? 9);
const sortClips = (list) => list.sort((a, b) => clipOrder(a) - clipOrder(b) || (b.score ?? -1) - (a.score ?? -1));

/** Página de uma live: o nome, o que dá para tocar e os cortes. O resto fica no menu. */
function jobCard(job) {
  const [label, cls, ic] = JOB_STATUS[job.status] || [job.status, "draft", "dot"];
  const thumb = thumbOf(job, "mqdefault"), phone = M.on();
  const gone = (job.clips || []).filter((c) => c.status === "rejected").length, showGone = state.rejIn === job.id;
  const clips = sortClips((job.clips || []).filter((c) => showGone || c.status !== "rejected"));
  const signals = { heatmap: "mais assistidos", audio: "áudio", transcricao: "transcrição", transcricao_parcial: "transcrição dos melhores trechos",
    chat: "chat da live", clips: "clipes da Twitch" };
  const meta = [esc(liveWhen(job))];
  const left = vodDaysLeft(job);
  if (left != null) meta.push(left <= 0 ? `<span class="vod-gone">o VOD já saiu da Twitch</span>` : `<span class="vod-left${left < 2 ? " soon" : ""}">sai da Twitch em ${daysText(left)}</span>`);
  if (job.step && !(job.status === "analyzing" && job.stages?.length)) meta.push(esc(job.step));
  if (job.run_url && job.status === "analyzing") meta.push(`<a href="${esc(job.run_url)}" target="_blank" rel="noopener">log</a>`);
  const info = [job.signals && `Sinais: ${job.signals.map((x) => signals[x] || x).join(", ")}`, job.auto === "twitch" && "Entrou sozinho da Twitch", job.auto === "acervo" && "Entrou sozinho do seu acervo no YouTube"].filter(Boolean).join(". ");
  const nDone = (job.clips || []).filter((c) => c.status === "done" && clipFiles(c).length).length, nOrig = originalsOf(job).length;
  const menu = `<details class="lv-menu"><summary class="btn ghost icon-only" aria-label="Mais opções da live">${icon("dots")}</summary><div>
      <a class="btn ghost" href="${esc(job.url)}" target="_blank" rel="noopener">${icon("external")}Abrir ${isTwitch(job) ? "na Twitch" : "no YouTube"}</a>
      ${job.yt?.duration && onAir(job) ? `<button type="button" class="ghost" data-act="manual">${icon("plus")}Novo corte por horário</button>` : ""}
      ${["ready", "error"].includes(job.status) ? `<button type="button" class="ghost" data-act="reanalyze">${icon("refresh")}Analisar de novo</button>` : ""}
      ${nDone > 1 ? `<button type="button" class="ghost" data-act="download-all">${icon("download")}Baixar os ${nDone} editados</button>` : ""}
      ${nOrig > 1 ? `<button type="button" class="ghost" data-act="download-originals">${icon("download")}Baixar os ${nOrig} originais</button>` : ""}
      <button type="button" class="ghost danger" data-act="delete-job">${icon("trash")}Excluir a análise</button>
      ${info ? `<p class="muted small">${esc(info)}.</p>` : ""}</div></details>`;
  const goneBtn = gone ? `<button type="button" class="link-btn small gone-btn" data-act="toggle-gone">${showGone ? "Esconder os descartados" : `Mostrar ${gone === 1 ? "1 descartado" : `${gone} descartados`}`}</button>` : "";
  const curve = curveSvg(job), list = `${clipsHtml(job, clips)}${goneBtn}`;
  return `
    <section class="card job" id="job-${esc(job.id)}" data-job="${esc(job.id)}">
      <div class="lv-head">
        ${phone || !thumb ? "" : `<img src="${esc(thumb)}" alt="">`}
        <div class="lv-t">${phone ? "" : `<h3 class="clamp">${esc(liveName(job))}</h3>`}<p class="muted small">${meta.filter(Boolean).join(" · ")}</p>
          ${job.status === "ready" ? "" : badgeHtml(label, cls, ic)}</div>
        ${phone ? "" : TV.button(job.id)}${menu}
      </div>
      ${phone ? `<div class="lv-play">${TV.button(job.id)}</div>` : ""}
      ${job.status === "error" ? errorHtml(job.error, job.run_url) : ""}
      ${stagesHtml(job)}
      ${(job.clips || []).some((c) => c.status !== "rejected") ? camAsk(job) : ""}
      ${phone ? `${list}${curve}` : `${curve}${list}`}
    </section>`;
}

// ------------------------------------------------------------------ VODs da Twitch automáticos
const TW_KEEP = [[7, "7 dias (padrão)"], [14, "14 dias (Afiliados)"], [60, "60 dias (Parceiros)"]];
const twCfg = () => state.data.twitch_watch || {};
const keepDays = () => Number(twCfg().keep_days) || 7;

/** Quantos dias faltam para a Twitch apagar o VOD (null se não dá para saber). */
function vodDaysLeft(job) {
  if (!isTwitch(job) || !job.vod_created_at) return null;
  return (Date.parse(job.vod_created_at) + keepDays() * 86400000 - Date.now()) / 86400000;
}

const daysText = (left) => (left < 1 ? `${Math.max(1, Math.round(left * 24))} h` : `${Math.floor(left)} ${Math.floor(left) === 1 ? "dia" : "dias"}`);

function renderTwitch() {
  const el = $("#twitch");
  if (!el || state.twitchEdit) return; // não apaga o que você está digitando
  const t = twCfg();
  const on = !!t.enabled;
  let status;
  if (!on) status = "Desligado. Ligue para cada live nova virar cortes sem você colar o link.";
  else if (t.error) status = `<span class="tw-err">${icon("alert")}${esc(t.error)}</span>`;
  else if (t.waiting_live) status = `${icon("dot")}Você está ao vivo agora. O VOD desta live entra quando ela acabar.`;
  else if (t.checked_at) status = `Última verificação ${timeHtml(t.checked_at, fmtAgo(t.checked_at))}.`;
  else status = "A primeira verificação acontece em até 1 hora, ou agora se clicar em Verificar agora.";
  if (on && t.last_found?.at) status += ` Último VOD novo encontrado ${timeHtml(t.last_found.at, fmtAgo(t.last_found.at))}.`;
  if (on && t.check_now) status += " Verificação pedida, começa em instantes…";
  el.innerHTML = `<div class="row space wrap"><h2 id="tw-h">VODs da Twitch automáticos</h2>${on ? badgeHtml("Ligado", "done", "check") : badgeHtml("Desligado", "info", "dot")}</div>
    <p class="muted small">Quando uma live sua termina, o VOD entra na lista abaixo e é analisado sozinho, com as opções de
      "Analisar um vídeo", antes de a Twitch apagar. Confere a cada hora.</p>
    <div class="grid3">
      <label>Seu canal na Twitch <input id="tw-channel" value="${esc(t.channel || "")}" placeholder="seucanal" autocomplete="off" spellcheck="false"></label>
      <label>A Twitch guarda seus VODs por <select id="tw-keep">${TW_KEEP.map(([v, l]) => `<option value="${v}" ${keepDays() === v ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <label class="inline"><input type="checkbox" id="tw-on" ${on ? "checked" : ""}> Analisar sozinho</label>
    </div>
    <p class="small tw-status">${status}</p>
    <div class="row wrap">
      <button class="primary small hidden" id="tw-save">${icon("check")}Salvar</button>
      ${on ? `<button class="ghost small" id="tw-check" ${t.check_now ? "disabled" : ""}>${icon("refresh")}Verificar agora</button>` : ""}
    </div>
    <p class="muted small">Precisa dos secrets TWITCH_CLIENT_ID e TWITCH_CLIENT_SECRET no GitHub (veja "VODs da Twitch" no README).</p>`;
}

async function saveTwitch() {
  const channel = $("#tw-channel").value.trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?twitch\.tv\//i, "").split(/[/?#]/)[0].toLowerCase();
  const enabled = $("#tw-on").checked;
  if (enabled && !/^[a-z0-9_]{3,25}$/.test(channel)) { toast("Escreva o nome do canal como aparece em twitch.tv/nome.", true); return; }
  let min = Math.max(5, Number($("#add-min").value) || 20), max = Math.min(180, Number($("#add-max").value) || 60);
  if (min > max) [min, max] = [max, min];
  $("#tw-save").disabled = true;
  try {
    await mutate((d) => {
      const cur = d.twitch_watch || {};
      const changed = cur.channel !== channel;
      d.twitch_watch = {
        ...cur, channel, enabled, keep_days: Number($("#tw-keep").value) || 7, options: { min, max },
        // Ao ligar (ou trocar de canal), só entram VODs dos últimos 3 dias, para não analisar o arquivo inteiro
        ...(enabled && (!cur.enabled || changed) ? { since: new Date(Date.now() - 3 * 86400000).toISOString(), check_now: true } : {}),
        ...(changed ? { error: null, checked_at: null, user_id: null, seen: [], last_found: null } : {}),
      };
    }, "shorts: VODs da Twitch automáticos");
    state.twitchEdit = null;
    render();
    toast(enabled ? "Salvo. Vou procurar VODs novos agora e depois a cada hora." : "Salvo. A análise automática está desligada.");
  } catch (e) {
    toast(e.message, true);
    $("#tw-save").disabled = false;
  }
}

// ------------------------------------------------------------------ acervo do YouTube (worker/acervo.py)
const acCfg = () => state.data.acervo || {};

function renderAcervo() {
  const a = acCfg(), on = !a.off, mine = state.data.items.filter((j) => j.auto === "acervo");
  const open = mine.filter((j) => (j.clips || []).some(isWaiting)).length;
  const status = !on ? "Desligado. Os vídeos que já entraram continuam na lista."
    : a.now ? "Pedido feito. O próximo vídeo entra assim que a fila de análise esvaziar."
    : open >= 2 ? `${open} vídeos do acervo esperam você revisar. O próximo entra depois disso.`
    : a.added_at ? `Último: ${esc(a.last || "")}, ${timeHtml(a.added_at, fmtAgo(a.added_at))}.`
    : "O primeiro vídeo entra quando não houver live esperando análise.";
  $("#acervo").innerHTML = `<div class="row space wrap"><h2 id="ac-h">Cortes do acervo</h2>${on ? badgeHtml("Ligado", "done", "check") : badgeHtml("Desligado", "info", "dot")}</div>
    <p class="muted small">Um vídeo antigo do YouTube por dia vira até 3 cortes para você revisar. Primeiro os que voltaram a crescer, depois os mais vistos, de 3 minutos a 2 horas. As lives da Twitch sempre passam na frente.</p>
    <p class="small">${status}</p>
    <div class="row wrap">${on ? `<button type="button" class="ghost small" data-ac="now" ${a.now ? "disabled" : ""}>${icon("plus")}Trazer um agora</button>` : ""}
      <button type="button" class="ghost small" data-ac="${on ? "off" : "on"}">${on ? "Desligar" : "Ligar"}</button></div>`;
}

async function acervoClick(ev) {
  const b = ev.target.closest("[data-ac]");
  if (!b) return;
  const k = b.dataset.ac;
  b.disabled = true;
  try {
    await mutate((d) => { const a = (d.acervo ||= {}); if (k === "now") a.now = true; else a.off = k === "off"; },
      { now: "shorts: trazer um vídeo do acervo", on: "shorts: ligar o acervo", off: "shorts: desligar o acervo" }[k]);
    render();
    toast({ now: "Pedido. O vídeo entra quando a fila de análise esvaziar.", on: "Acervo ligado.", off: "Acervo desligado." }[k]);
  } catch (e) { b.disabled = false; toast(e.message, true); }
}

// ------------------------------------------------------------------ top 10 de todos os vídeos
const TOP_N = 10;

/** Cortes sugeridos (ainda não revisados) com nota mais alta, de todos os vídeos. Descartados ou aprovados saem. */
function topClips() {
  const list = [];
  for (const job of state.data.items) {
    if (job.status !== "ready") continue;
    const left = vodDaysLeft(job);
    if (left != null && left <= 0) continue; // VOD já saiu da Twitch: não dá mais para gerar
    for (const clip of job.clips || []) {
      if (isWaiting(clip) && clip.score != null) list.push([job, clip]);
    }
  }
  list.sort((a, b) => b[1].score - a[1].score || String(b[0].created_at || "").localeCompare(String(a[0].created_at || "")));
  return list.slice(0, TOP_N);
}

/** Cortes que você salvou para editar e gerar depois, dos mais novos para os mais antigos. */
function savedClips() {
  return state.data.items.flatMap((j) => (j.clips || []).filter(isSaved).map((c) => [j, c]))
    .sort((a, b) => String(b[1].saved_at).localeCompare(String(a[1].saved_at)));
}

/** Salvos que ainda dá para gerar (o VOD continua na Twitch). */
const savedReady = () => savedClips().filter(([j]) => onAir(j));

/** Texto e botões do topo da lista de salvos (computador e celular). */
function savedIntro() {
  const n = savedReady().length;
  const soon = savedReady().map(([j]) => vodDaysLeft(j)).filter((d) => d != null && d < 3);
  return `<p class="muted small">Rascunhos que você guardou. Edite e gere quando quiser, enquanto o VOD estiver na Twitch.</p>
    ${soon.length ? `<p class="small vod-left soon">${soon.length === 1 ? "1 corte é de um VOD que sai" : `${soon.length} cortes são de VODs que saem`} da Twitch em menos de 3 dias (o primeiro em ${daysText(Math.min(...soon))}). Gere antes disso.</p>` : ""}
    <div class="row wrap">${n ? `<button type="button" class="primary small" data-act="gen-saved">${icon("cut")}${n === 1 ? "Gerar o corte salvo" : `Gerar os ${n} salvos`}</button>` : ""}
      ${TV.button("saved").replace("primary", "ghost")}</div>`;
}

const APPROVED_ORDER = { error: 0, done: 1, rendering: 2, approved: 3 };
/** Cortes que você mandou gerar, de todos os vídeos: os que falharam, os prontos (mais novos antes) e os que ainda vão ser gerados. */
function approvedClips() {
  return state.data.items.flatMap((j) => (j.clips || []).filter((c) => c.status in APPROVED_ORDER).map((c) => [j, c]))
    .sort(([, a], [, b]) => APPROVED_ORDER[a.status] - APPROVED_ORDER[b.status] || String(b.rendered_at || "").localeCompare(String(a.rendered_at || "")));
}

/** "3 prontos · 1 gerando · 1 com erro" */
function approvedSummary() {
  const list = approvedClips(), n = (...st) => list.filter(([, c]) => st.includes(c.status)).length;
  const done = n("done"), busy = n("approved", "rendering"), bad = n("error");
  return [done && `${done} pronto${done === 1 ? "" : "s"}`, busy && `${busy} gerando`, bad && `${bad} com erro`].filter(Boolean).join(" · ");
}

/** Listas que juntam cortes de todos os vídeos, abertas no lugar de um vídeo (computador e celular). */
const MIXED = ["top", "saved", "approved", "rejected"];
const mixedClips = (k) => (k === "rejected" ? rejectedClips() : k === "approved" ? approvedClips() : k === "saved" ? savedClips() : topClips());
const mixedTitle = (k) => (k === "rejected" ? "Cortes descartados" : k === "approved" ? "Cortes prontos" : k === "saved" ? "Cortes salvos" : `Top ${TOP_N} cortes`);
const approvedIntro = () => `<p class="muted small">Os vídeos que você gerou, de todas as lives. Abra um para assistir e baixar.</p>`;

/** Live de onde o corte saiu e, nos salvos, quanto tempo o VOD ainda fica no ar. */
function clipSource(job, saved) {
  const left = saved ? vodDaysLeft(job) : null;
  return `<span class="top-src clamp">${esc(liveName(job))}, ${esc(liveWhen(job).split(" · ")[0])}</span>${left == null ? ""
    : `<small class="${left < 3 ? "vod-left soon" : "muted"}">${left <= 0 ? "VOD já saiu do ar" : `sai do ar em ${daysText(left)}`}</small>`}`;
}

function topHtml() {
  if (state.sel === "rejected") {
    const [j, c] = state.topOpen ? findClip(state.data, ...state.topOpen.split("/")) : [];
    return `<section class="card cuts-top" aria-labelledby="top-h"><h2 id="top-h">${mixedTitle("rejected")}</h2><p class="muted small">De todas as lives. Restaurar devolve o corte para a revisão.</p>
      ${c?.status === "rejected" ? `<div class="clip-open"><div class="clip-open-head"><span>${esc(liveName(j))}</span><button type="button" class="ghost small" data-open="">Fechar</button></div>${clipCard(j, c)}</div>` : ""}${rejectedHtml(rejectedClips())}</section>`;
  }
  const saved = state.sel === "saved", approved = state.sel === "approved";
  const top = mixedClips(state.sel);
  let idx = top.findIndex(([j, c]) => clipKey(j.id, c.id) === state.topOpen);
  // O corte aberto saiu (descartado, salvo ou mandado gerar): abre o próximo, que subiu para o mesmo lugar
  if (idx < 0 && state.topOpen && state.topIdx != null && top.length) idx = Math.min(state.topIdx, top.length - 1);
  state.topOpen = idx >= 0 ? clipKey(top[idx][0].id, top[idx][1].id) : null;
  state.topIdx = idx >= 0 ? idx : null;
  const open = idx >= 0 ? top[idx] : null;
  return `<section class="card cuts-top" aria-labelledby="top-h"><div class="row space wrap"><h2 id="top-h">${mixedTitle(state.sel)}</h2>
      <span class="muted small">${approved ? approvedSummary() : !saved && top.length ? `nota ${top[0][1].score} a ${top.at(-1)[1].score}` : ""}</span></div>
    ${approved ? approvedIntro() : saved ? savedIntro() : `<p class="muted small">Os cortes sugeridos com nota mais alta de todos os vídeos analisados. Ao gerar, salvar ou descartar um, ele sai daqui e o próximo melhor entra.</p>
    ${TV.button("top", `Tocar o Top ${TOP_N}`)}`}
    ${pickTools(top)}${top.length ? `<div class="clip-grid top-grid${approved ? " with-st" : ""}">${top.map(([job, clip], i) => `<div class="top-item" data-job="${esc(job.id)}">
        ${clipTile(job, clip, i === idx)}
        ${clipSource(job, saved)}
      </div>`).join("")}</div>
      ${open ? `<div class="clip-open"><div class="clip-open-head"><span>de <a href="#job-${esc(open[0].id)}" data-goto="${esc(open[0].id)}">${esc(liveName(open[0]))}</a></span>
        <button type="button" class="ghost small" data-open="" data-top="1">Fechar</button></div>${clipCard(open[0], open[1])}</div>`
        : `<p class="muted small" style="margin-top:8px">Toque num corte para ${approved ? "assistir e baixar" : "ver, salvar ou gerar"}.</p>`}`
      : `<p class="muted">${approved ? "Nenhum corte pronto ainda." : saved ? "Nenhum corte salvo." : "Nenhum corte esperando revisão. Quando uma live nova for analisada, os melhores aparecem aqui."}</p>`}</section>`;
}

// ------------------------------------------------------------------ o que falta fazer
/** O VOD ainda está na Twitch (ou o vídeo é do YouTube): dá para tocar e gerar. */
const onAir = (j) => { const left = vodDaysLeft(j); return left == null || left > 0; };
/** Vídeo sem nada esperando você: todos os cortes julgados, ou o VOD já saiu do ar. */
const isReviewed = (j) => j.status === "ready" && !(j.clips || []).some((c) => (isWaiting(c) && onAir(j)) || isSaved(c) || ["approved", "rendering", "error"].includes(c.status));

/** Linhas dos vídeos, com os já revisados recolhidos numa linha só. */
function rowsHtml(items, row) {
  const done = items.filter(isReviewed), rest = items.filter((j) => !isReviewed(j));
  if (done.length < 2) return items.map(row).join("");
  const n = done.length, open = state.showReviewed || done.some((j) => j.id === state.sel);
  return `${rest.map(row).join("")}<button type="button" class="rev-row" data-reviewed aria-expanded="${open}"><span>${icon("check")}${n} vídeos revisados</span><b>${open ? "Esconder" : "Mostrar"}</b></button>${open ? done.map(row).join("") : ""}`;
}

/** Topo da página: o que falta revisar; sem isso, o que falta gerar. */
function todoHtml() {
  const wait = state.data.items.filter(onAir)
    .map((j) => [j, (j.clips || []).filter(isWaiting).length]).filter(([, n]) => n);
  const n = wait.reduce((s, [, k]) => s + k, 0), saved = savedReady().length;
  const go = (k) => (M.on() ? `data-view="${k}"` : `data-sel="${k}"`);
  const savedBtn = saved ? `<button type="button" class="${n ? "ghost" : "primary"} small" ${go("saved")}>${icon("cut")}${saved === 1 ? "1 salvo para gerar" : `${saved} salvos para gerar`}</button>` : "";
  const busy = state.data.items.filter((j) => ["new", "analyzing"].includes(j.status)).length;
  if (!state.data.items.length) return "";
  const soon = wait.map(([j]) => vodDaysLeft(j)).filter((d) => d != null && d < 3);
  const head = n ? `${n} ${n === 1 ? "corte" : "cortes"} para revisar` : "Tudo revisado";
  const sub = [n ? `de ${wait.length} ${wait.length === 1 ? "vídeo" : "vídeos"}` : "", busy ? `${busy} ${busy === 1 ? "vídeo sendo analisado" : "vídeos sendo analisados"}` : "",
    !n && !saved && !busy ? "Quando uma live nova for analisada, os cortes aparecem aqui." : ""].filter(Boolean).join(" · ");
  return `<div class="todo-t"><h2>${head}</h2>${sub ? `<p class="muted small">${sub}</p>` : ""}
      ${soon.length ? `<p class="small vod-left soon">O primeiro VOD sai da Twitch em ${daysText(Math.min(...soon))}.</p>` : ""}</div>
    <div class="row wrap">${TV.button("all")}${savedBtn}</div>${draftsHtml()}${queueHtml()}`;
}

/** Analisar um vídeo, Twitch e Nomes e estilo: uma linha de botões que abre um painel por vez. */
function renderTools() {
  const p = state.panel, on = twCfg().enabled;
  document.querySelectorAll("#tools [data-panel]").forEach((b) => b.setAttribute("aria-expanded", String(b.dataset.panel === p)));
  $("#tools-tw").textContent = twCfg().error ? "com erro" : on ? "ligada" : "desligada";
  $("#tools-ac").textContent = acCfg().off ? "desligado" : "ligado";
  for (const id of ["add", "twitch", "acervo", "prefs"]) $(`#${id}`).classList.toggle("hidden", id !== p);
}
function openPanel(id) {
  state.panel = state.panel === id ? null : id;
  renderTools();
  if (state.panel === "add") $("#add-url").focus({ preventScroll: true });
}

function render() {
  keepDrafts();
  rescore();
  renderTwitch();
  renderAcervo();
  renderPrefs();
  renderTools();
  M.setCuts(state.data.items.filter(onAir).reduce((n, j) => n + (j.clips || []).filter(isWaiting).length, 0));
  $("#play-all").innerHTML = todoHtml();
  $("#cut-tabs").innerHTML = tabsHtml();
  if (M.on()) { renderPhone(); renderPickBar(); return; }
  $("#top10").classList.add("hidden");
  const items = [...state.data.items].reverse();
  const box = $("#jobs");
  box.setAttribute("aria-busy", "false");
  if (!items.length) {
    box.innerHTML = `<div class="card empty"><svg viewBox="0 0 84 62" aria-hidden="true"><rect x="4" y="8" width="76" height="48" rx="11" fill="#fb7299" opacity=".18"/>
      <rect x="30" y="12" width="24" height="40" rx="5" fill="var(--card)" stroke="#fb7299" stroke-width="2"/><path d="M38 26l9 6-9 6z" fill="#00aeec"/></svg>
      <b>Nenhum vídeo analisado ainda</b><p class="muted">Cole um link do YouTube ou de um VOD da Twitch acima e clique em Analisar.</p>
      <button class="primary small" data-act="focus-add">${icon("plus")}Colar um link</button></div>`;
    renderPickBar();
    return;
  }
  // Veio da fila com "Checar cortes": abre esse vídeo uma vez
  let jump = null;
  if (!state.jumped && location.hash.startsWith("#job-")) {
    jump = items.find((j) => j.id === decodeURIComponent(location.hash.slice(5)));
    if (jump) { state.jumped = true; state.sel = jump.id; }
  }
  const top = topClips();
  const saved = savedClips();
  const approved = approvedClips();
  if (!MIXED.includes(state.sel) && !items.some((j) => j.id === state.sel)) state.sel = top.length ? "top" : state.landed ? items[0].id : saved.length ? "saved" : approved.length ? "approved" : items[0].id; // ao abrir, o que houver para fazer; na aba Revisar, as lives
  state.landed = true;
  // Lista de um lado, um vídeo do outro; a rolagem da lista fica onde estava
  if (!box.querySelector(".cuts-list")) box.innerHTML = `<div class="cuts"><nav class="cuts-list" aria-label="Vídeos analisados"></nav><div class="cuts-pane"></div></div>`;
  const list = box.querySelector(".cuts-list");
  const html = `${top.length ? `<button type="button" class="job-row" data-sel="top" aria-current="${state.sel === "top"}"><span class="ms-l"><b>Top ${TOP_N} cortes</b><small class="jr-m"><span>notas de ${top.at(-1)[1].score} a ${top[0][1].score}, de todos os vídeos</span></small></span></button>` : ""}`
    + rowsHtml(items, (j) => phoneJobRow(j).replace(`data-view="${esc(j.id)}" id="job-${esc(j.id)}"`, `data-sel="${esc(j.id)}" aria-current="${state.sel === j.id}"`));
  if (list.dataset.sig !== html) {
    const f = list.contains(document.activeElement) ? document.activeElement.dataset.sel : null;
    list.innerHTML = html;
    list.dataset.sig = html;
    if (f) list.querySelector(`[data-sel="${CSS.escape(f)}"]`)?.focus({ preventScroll: true });
  }
  box.querySelector(".cuts-pane").innerHTML = MIXED.includes(state.sel) ? topHtml() : jobCard(items.find((j) => j.id === state.sel));
  renderPickBar();
  if (jump) {
    list.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
    $("#jobs-wrap").scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

/** Abre outro vídeo (ou o Top 10) ao lado da lista. */
function selectJob(id) {
  state.sel = id;
  state.topOpen = state.topIdx = null;
  state.playing = null;
  render();
  const pane = document.querySelector(".cuts-pane");
  if (pane?.getBoundingClientRect().top < 0) pane.scrollIntoView({ block: "start" });
}

async function refresh(force = true) {
  try {
    await flushOutbox();
    if (!TV.isOpen()) await TV.flush(); // escolhas do "Tocar os cortes" que ficaram por gravar
    const changed = await loadJobs();
    pruneDrafts();
    state.offline = false;
    if (force || changed) render();
    loadRuns();
  } catch (e) {
    const f = friendlyError(e.message);
    if (isOffline(e) && state.offline) return; // já avisou que está sem internet
    state.offline = isOffline(e);
    toast(e.status ? `${f.title}. ${f.hint}` : e.message, true);
  }
}

async function addJob() {
  let url = $("#add-url").value.trim();
  const vod = twitchVodId(url);
  if (vod) url = `https://www.twitch.tv/videos/${vod}`;
  else if (!youtubeId(url)) {
    toast(/twitch\.tv/i.test(url) ? "Use o link de um VOD da Twitch (twitch.tv/videos/…). Links de canal ou de clipe não servem." : "Link do YouTube ou da Twitch inválido.", true);
    return;
  }
  let min = Math.max(5, Number($("#add-min").value) || 20);
  let max = Math.min(180, Number($("#add-max").value) || 60);
  if (min > max) [min, max] = [max, min];
  $("#add-btn").disabled = true;
  try {
    await mutate((d) => {
      d.items.push({ id: newId(), url, status: "new", options: { min, max }, created_at: new Date().toISOString(), clips: [] });
    }, "shorts: analisar vídeo");
    $("#add-url").value = "";
    toast("Adicionado. O GitHub Actions começa em ~1 minuto.");
  } catch (e) {
    toast(e.message, true);
  } finally {
    $("#add-btn").disabled = false;
  }
}

function findClip(d, jobId, clipId) {
  const job = d.items.find((j) => j.id === jobId);
  return [job, job?.clips?.find((c) => c.id === clipId)];
}

function validateEdits(job, clip) {
  const c = view(job, clip);
  const dur = job.yt?.duration || Infinity;
  if (!(c.start >= 0) || !(c.end > c.start)) return "O fim precisa ser depois do início.";
  if (c.end > dur + 1) return `O vídeo só tem ${fmtT(dur)}.`;
  if (c.end - c.start > 180) return "Shorts podem ter no máximo 3 minutos.";
  return null;
}

/** Grava um corte. Devolve true só quando gravou; `ok` (texto ou [texto, opções]) é o aviso que aparece nesse caso. */
async function saveClip(jobId, clipId, extra, message, ok = null) {
  const key = clipKey(jobId, clipId);
  const edits = state.edits[key] || {};
  const [job, clip] = findClip(state.data, jobId, clipId);
  if (job && clip) {
    const err = validateEdits(job, clip);
    if (err && extra.status !== "rejected" && (extra.status === "approved" || Object.keys(edits).length)) { toast(`${err} Nada foi salvo.`, true); return false; }
  }
  const phrases = edits.sub_edits ? phrasesOf(job, view(job, clip)) || [] : [];
  let names = [];
  try {
    await mutate((d) => {
      const [, cur] = findClip(d, jobId, clipId);
      if (!cur) throw new Error("Esse corte foi removido.");
      if (edits.sub_edits) names = learnNames(d, edits.sub_edits, phrases);
      if (cur.status === "rendering") throw new Error("Esse corte está sendo gerado agora; espere terminar.");
      Object.assign(cur, edits, extra);
      const camEdit = state.camEdits[jobId];
      if (camEdit && (cur.layout === "cam")) {
        const j = d.items.find((x) => x.id === jobId);
        Object.assign(j, { cam: camEdit, cam_source: "manual", cam_ok: true, cam_status: "done" });
      }
    }, message);
    delete state.edits[key];
    if (findClip(state.data, jobId, clipId)[1]?.layout === "cam") delete state.camEdits[jobId];
    render();
    if (ok) toast(...[].concat(ok));
    if (names.length) setTimeout(() => toast(`${names.join(", ")} ${names.length === 1 ? "entrou" : "entraram"} na sua lista de nomes.`), 1800);
    return true;
  } catch (e) {
    saveFailed(e, () => saveClip(jobId, clipId, extra, message, ok));
    return false;
  }
}

/** No computador, depois de salvar, gerar ou descartar, abre o próximo corte da mesma live que falta revisar. */
function nextInPane(jobId, clipId) {
  if (M.on() || state.sel !== jobId) return;
  const job = state.data.items.find((j) => j.id === jobId), list = sortClips([...(job?.clips || [])]).filter((c) => isWaiting(c) && c.id !== clipId);
  if (list.length) { state.open[jobId] = list[0].id; state.playing = null; render(); }
}

async function onAction(btn) {
  const act = btn.dataset.act;
  const jobEl = btn.closest("[data-job]");
  const clipEl = btn.closest("[data-clip]");
  const jobId = jobEl?.dataset.job;
  const clipId = clipEl?.dataset.clip;
  const key = clipId ? clipKey(jobId, clipId) : null;
  switch (act) {
    case "play":
      delete state.hear[key];
      state.playing = state.playing === key ? null : key;
      render();
      break;
    case "hear":
      state.hear[key] = Number(btn.dataset.t);
      state.playing = key;
      render();
      break;
    case "cam-yes":
      try { await camYes(state.data.items.find((x) => x.id === jobId)); } catch (e) { toast(e.message, true); }
      break;
    case "cam-no":
      state.camTry[jobId] = (state.camTry[jobId] || 0) + 1;
      render();
      break;
    case "cam-again":
      delete state.camTry[jobId];
      render();
      break;
    case "title-pick":
      editClip(key, { title: btn.dataset.title });
      break;
    case "titles":
      try {
        await mutate((d) => {
          const [, cur] = findClip(d, jobId, clipId);
          if (!cur) throw new Error("Esse corte foi removido.");
          Object.assign(cur, { titles_status: "pending", titles_error: null });
        }, `shorts: títulos ${jobId}/${clipId}`);
        toast("Pedi três títulos. Chegam em uns 2 minutos.");
      } catch (e) { toast(e.message, true); }
      break;
    case "style-save": {
      const [job, clip] = findClip(state.data, jobId, clipId);
      if (!clip) break;
      try {
        await saveStyle(styleOf(view(job, clip)));
        toast("Guardado. Os próximos cortes já vêm assim, e os que faltam revisar também.");
      } catch (e) { toast(e.message, true); }
      break;
    }
    case "nudge": {
      const job = state.data.items.find((x) => x.id === jobId);
      const clip = job?.clips.find((x) => x.id === clipId);
      if (!clip) break;
      const c = view(job, clip), d = Number(btn.dataset.d), dur = job.yt?.duration || Infinity;
      if (btn.dataset.edge === "start") setClipTimes(key, Math.min(Math.max(0, c.start + d), c.end - 1), c.end);
      else setClipTimes(key, c.start, Math.max(Math.min(dur, c.end + d), c.start + 1));
      document.querySelector(`[id="clip-${CSS.escape(key)}"] [data-act=nudge][data-edge="${btn.dataset.edge}"][data-d="${btn.dataset.d}"]`)?.focus();
      break;
    }
    case "safe":
      state.safe = btn.dataset.app || "";
      localStorage.setItem("yt2bili.safe", state.safe);
      render();
      break;
    case "sub-up":
      editClip(key, { sub_pos: "middle" });
      toast("Legenda no meio da tela.");
      break;
    case "key-add":
    case "key-del":
    case "key-go": {
      const job = state.data.items.find((x) => x.id === jobId);
      const clip = job?.clips.find((x) => x.id === clipId);
      if (!clip) break;
      const c = view(job, clip);
      if (act === "key-go") { state.kt[key] = Number(btn.dataset.t); render(); break; }
      const keys = sortKeys(c.crop_keys);
      if (act === "key-del") keys.splice(Number(btn.dataset.i), 1);
      else setKey(keys, state.kt[key] || 0, cropAt(c, state.kt[key] || 0));
      editClip(key, { crop_keys: keys });
      break;
    }
    case "approve":
      delete state.editing[key];
      if (await saveClip(jobId, clipId, { status: "approved", error: null, step: null, next_try_at: null, yt_blocks: 0 }, `shorts: aprovar ${jobId}/${clipId}`,
        "Na fila para gerar. O aviso aparece aqui quando ficar pronto.")) nextInPane(jobId, clipId);
      break;
    case "save":
      await saveClip(jobId, clipId, {}, `shorts: editar ${jobId}/${clipId}`, "Mudanças salvas.");
      break;
    case "discard-edits": {
      const [job, clip] = findClip(state.data, jobId, clipId), cam = clip && view(job, clip).layout === "cam";
      delete state.edits[key];
      if (cam) delete state.camEdits[jobId];
      render();
      break;
    }
    case "reject": {
      const [, clip] = findClip(state.data, jobId, clipId);
      if (!clip) break;
      const was = { status: clip.status, saved_at: clip.saved_at || null };
      if (await saveClip(jobId, clipId, { status: "rejected" }, `shorts: descartar ${jobId}/${clipId}`,
        ["Corte descartado.", { action: { label: "Desfazer", fn: () => saveClip(jobId, clipId, was, `shorts: restaurar ${jobId}/${clipId}`, "Corte de volta.") } }])) nextInPane(jobId, clipId);
      break;
    }
    case "keep": {
      const [job, clip] = findClip(state.data, jobId, clipId);
      if (!clip) break;
      const drop = isSaved(clip) && !isDirty(job, view(job, clip));
      if (await saveClip(jobId, clipId, { saved_at: drop ? null : new Date().toISOString() }, `shorts: ${drop ? "tirar dos salvos" : "salvar"} ${jobId}/${clipId} [skip ci]`,
        drop ? "Tirado dos salvos. Ele volta para revisar." : "Salvo. Está na aba Salvos.") && !drop) nextInPane(jobId, clipId);
      break;
    }
    case "edit-on":
      state.editing[key] = true;
      state.playing = null;
      pv.tab = "trecho";
      render();
      break;
    case "edit-off":
      delete state.editing[key];
      state.playing = null;
      render();
      break;
    case "watch":
      state.watch[key] = btn.dataset.v;
      render();
      break;
    case "pick":
      onFieldChange({ closest: (q) => btn.closest(q), dataset: { f: btn.dataset.f }, value: btn.dataset.v });
      refocus(key, `[data-act="pick"][data-f="${btn.dataset.f}"][data-v="${btn.dataset.v}"]`);
      break;
    case "wedge":
      state.wpick[key] = btn.dataset.v;
      render();
      break;
    case "word": {
      const [job, clip] = findClip(state.data, jobId, clipId);
      if (clip) pickWord(key, job, view(job, clip), btn);
      break;
    }
    case "drafts-save": await saveDrafts(); break;
    case "drafts-undo": undoDrafts(); break;
    case "more-rejected":
      state.moreRejected = (state.moreRejected || 40) + 40;
      render();
      break;
    case "toggle-gone":
      state.rejIn = state.rejIn === jobId ? null : jobId;
      render();
      break;
    case "gen-saved":
      state.picked = new Set(savedReady().map(([j, c]) => clipKey(j.id, c.id)));
      renderPickBar();
      btn.disabled = true;
      await savePicked("approved");
      btn.disabled = false;
      break;
    case "restore": {
      const [, clip] = findClip(state.data, jobId, clipId);
      if (!clip) break;
      const done = !!(clip.file_url || clipFiles(clip).length);
      await saveClip(jobId, clipId, { status: done ? "done" : "suggested", why: null }, `shorts: restaurar ${jobId}/${clipId} [skip ci]`,
        `Corte restaurado. Está em ${done ? "Prontos" : isSaved({ ...clip, status: "suggested" }) ? "Salvos" : "Revisar"}.`);
      break;
    }
    case "unapprove": {
      const [, clip] = findClip(state.data, jobId, clipId);
      if (!clip) break;
      const done = clipFiles(clip).length > 0;
      await saveClip(jobId, clipId, { status: done ? "done" : "suggested" }, `shorts: cancelar ${jobId}/${clipId} [skip ci]`, "Geração cancelada.");
      break;
    }
    case "reanalyze":
      try {
        await mutate((d) => {
          const j = d.items.find((x) => x.id === jobId);
          if (j) Object.assign(j, { status: "new", error: null, step: null, next_try_at: null, yt_blocks: 0 });
        }, `shorts: analisar de novo ${jobId}`);
        toast("Vai analisar de novo. Os cortes na fila e os prontos são mantidos.");
      } catch (e) { toast(e.message, true); }
      break;
    case "manual": {
      const job = state.data.items.find((x) => x.id === jobId);
      if (job) openListen(jobId, freePeak(job));
      break;
    }
    case "save-cam":
    case "cam-auto": {
      const job = state.data.items.find((x) => x.id === jobId);
      const cam = act === "save-cam" ? state.camEdits[jobId] : job?.cam_auto;
      if (!cam) break;
      try {
        await mutate((d) => {
          const j = d.items.find((x) => x.id === jobId);
          if (j) Object.assign(j, { cam, cam_source: act === "save-cam" ? "manual" : "auto", cam_ok: act === "save-cam", cam_status: "done" });
        }, `shorts: camera ${jobId}`);
        delete state.camEdits[jobId];
        render();
        toast("Área da câmera salva. Gere (de novo) os cortes para aplicar.");
      } catch (e) { toast(e.message, true); }
      break;
    }
    case "discard-cam":
      delete state.camEdits[jobId];
      render();
      break;
    case "cam-detect":
      try {
        await mutate((d) => {
          const j = d.items.find((x) => x.id === jobId);
          if (j) Object.assign(j, { cam_status: "pending", cam_error: null });
        }, `shorts: procurar camera ${jobId}`);
        toast("Vou procurar a sua câmera no vídeo. Leva uns 2 minutos.");
      } catch (e) { toast(e.message, true); }
      break;
    case "focus-add":
      if (state.panel !== "add") openPanel("add");
      $("#add-url").focus();
      break;
    case "caption": {
      const [job, clip] = findClip(state.data, jobId, clipId);
      if (!clip) break;
      try {
        await navigator.clipboard.writeText(captionFor(job, clip));
        toast("Texto copiado. Cole no TikTok, Reels ou Kwai junto com o vídeo.");
      } catch (_) {
        toast("Não consegui copiar. Seu navegador bloqueou a área de transferência.", true);
      }
      break;
    }
    case "reel":
      try {
        await mutate((d) => {
          const [, cur] = findClip(d, jobId, clipId);
          if (!cur) throw new Error("Esse corte foi removido.");
          if (cur.status !== "done") throw new Error("Gere o corte antes de publicar como Reel.");
          cur.fb_reel = { status: "pending" };
        }, `shorts: reel ${jobId}/${clipId}`);
        toast("Na fila. O Reel sai na sua Página do Facebook em alguns minutos.");
      } catch (e) { toast(e.message, true); }
      break;
    case "original":
      try {
        await mutate((d) => {
          const [, cur] = findClip(d, jobId, clipId);
          if (!cur) throw new Error("Esse corte foi removido.");
          if (cur.status !== "done") throw new Error("Gere o corte: o original sai junto.");
          cur.original = { ...(cur.original?.url ? { url: cur.original.url } : {}), status: "pending" }; // url: o arquivo antigo sai quando o novo subir
        }, `shorts: original ${jobId}/${clipId}`);
        toast("Preparando o original. Fica pronto em alguns minutos.");
      } catch (e) { toast(e.message, true); }
      break;
    case "download-originals":
    case "download-all": {
      const job = state.data.items.find((x) => x.id === jobId);
      const files = act === "download-originals" ? originalsOf(job) : (job?.clips || []).filter((c) => c.status === "done").flatMap((c) => clipFiles(c).map(([, f]) => f.url));
      toast(`Baixando ${files.length} arquivos. Se o navegador perguntar, permita vários downloads.`);
      for (const url of files) {
        const a = document.createElement("a");
        a.href = url;
        a.download = "";
        document.body.appendChild(a);
        a.click();
        a.remove();
        await new Promise((r) => setTimeout(r, 900));
      }
      break;
    }
    case "delete-job": {
      // Exclui na hora e oferece "Desfazer"
      let removed = null, index = -1, past = [];
      try {
        await mutate((d) => {
          index = d.items.findIndex((x) => x.id === jobId);
          if (index < 0) return;
          past = structuredClone(d.prefs?.past || []);
          keepLessons(d, d.items[index]);
          [removed] = d.items.splice(index, 1);
        }, `shorts: excluir ${jobId}`);
        if (removed) {
          toast("Análise excluída.", {
            action: {
              label: "Desfazer",
              fn: () => mutate((d) => {
                if (d.prefs) d.prefs.past = past;
                if (!d.items.some((x) => x.id === removed.id)) d.items.splice(Math.min(index, d.items.length), 0, removed);
              }, `shorts: desfazer exclusão ${removed.id}`)
                .then(() => toast("Exclusão desfeita."))
                .catch((e) => toast(e.message, true)),
            },
          });
        }
      } catch (e) { toast(e.message, true); }
      break;
    }
  }
}

/** Devolve o foco ao mesmo controle depois de redesenhar (teclado e leitor de tela). */
function refocus(key, sel) { document.querySelector(`[id="clip-${CSS.escape(key)}"] ${sel}`)?.focus({ preventScroll: true }); }

/** Junta mudanças às edições não salvas do corte e redesenha. */
function editClip(key, patch) {
  state.edits[key] = { ...(state.edits[key] || {}), ...patch };
  render();
}

/** Ponto do enquadramento no momento t (substitui um ponto a menos de 0,3 s). */
function setKey(keys, t, x) {
  const r = (v, n) => Math.round(v * n) / n;
  const i = keys.findIndex(([kt]) => Math.abs(kt - t) < 0.3);
  if (i >= 0) keys[i] = [r(t, 10), r(x, 1000)];
  else keys.push([r(t, 10), r(x, 1000)]);
  keys.sort((a, b) => a[0] - b[0]);
  return keys;
}

function onFieldChange(input) {
  const clipEl = input.closest(".clip"); // campo ou botão de escolha
  const jobId = clipEl.dataset.job, clipId = clipEl.dataset.clip;
  const key = clipKey(jobId, clipId);
  const f = input.dataset.f;
  let v;
  if (f === "start" || f === "end") {
    v = parseT(input.value);
    if (v == null) { toast("Use o formato m:ss (ex.: 12:34) ou segundos.", true); return; }
    v = Math.round(v * 10) / 10;
  } else if (f === "crop_x") v = Number(input.value) / 100;
  else if (f === "zoom") v = Number(input.value) / 100;
  else if (["subs", "title_on", "sub_upper"].includes(f)) v = input.checked;
  else v = input.value;
  const extra = f === "layout" ? { layout_set: true } : {};
  if (f === "frame_mode" && v === "keys") {
    // Começa com um ponto no início, na posição atual
    const job = state.data.items.find((x) => x.id === jobId);
    const c = view(job, job.clips.find((x) => x.id === clipId));
    if (!(c.crop_keys || []).length) extra.crop_keys = [[0, Math.round(Number(c.crop_x ?? 0.5) * 1000) / 1000]];
  }
  state.edits[key] = { ...(state.edits[key] || {}), [f]: v, ...extra };
  if (state.playing === key && ["start", "end"].includes(f)) state.playing = null;
  render();
}

// ------------------------------------------------------------------ init
function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || "";
  state.token = localStorage.getItem("yt2bili.token") || "";
  const ok = !!(state.repo && state.token);
  $("#need-token").classList.toggle("hidden", ok);
  $("#play-all").classList.toggle("hidden", !ok);
  $("#tools").classList.toggle("hidden", !ok);
  $("#jobs-wrap").classList.toggle("hidden", !ok);
  $("#top10").classList.toggle("hidden", true);
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  if (!ok) return;

  readDrafts();
  initListen();
  $("#cut-q").addEventListener("input", renderSearch);
  $("#add-btn").onclick = addJob;
  const optSum = () => { $("#add-opts-sum").textContent = `Cada corte de ${$("#add-min").value || 20} a ${$("#add-max").value || 60} s`; };
  ["#add-min", "#add-max"].forEach((id) => $(id).addEventListener("input", optSum));
  $("#tools").addEventListener("click", (ev) => { const b = ev.target.closest("[data-panel]"); if (b) openPanel(b.dataset.panel); });
  $("#prefs").addEventListener("click", prefsClick);
  document.addEventListener("cortes:fala", (ev) => {
    if ($("#cut-q").value.trim().length >= 3) renderSearch();
    if ($("#listen").open) { paintListen(); return; }
    if (state.data.items.some((j) => j.id === ev.detail) && !document.activeElement?.matches?.("#jobs input, #scr-clip input, #jobs select, #scr-clip select, #jobs textarea, #cut-q") && !TV.isOpen()) render();
  });
  const twDirty = () => { state.twitchEdit = true; $("#tw-save").classList.remove("hidden"); };
  $("#twitch").addEventListener("input", (ev) => { if (ev.target.matches("input, select")) twDirty(); });
  $("#twitch").addEventListener("change", (ev) => { if (ev.target.matches("input, select")) twDirty(); });
  $("#twitch").addEventListener("click", async (ev) => {
    if (ev.target.closest("#tw-save")) saveTwitch();
    else if (ev.target.closest("#tw-check")) {
      try {
        await mutate((d) => { if (d.twitch_watch) d.twitch_watch.check_now = true; }, "shorts: verificar VODs da Twitch agora");
        toast("Vou procurar VODs novos agora. Leva 1 a 2 minutos.");
      } catch (e) { toast(e.message, true); }
    }
  });
  $("#acervo").addEventListener("click", acervoClick);
  $("#btn-refresh").onclick = () => refresh(true);
  $("#btn-run").onclick = async () => {
    try {
      await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
      toast("Processamento disparado. Começa em alguns segundos.");
      setTimeout(loadRuns, 4000);
    } catch (e) { toast(e.message, true); }
  };
  TV.init();
  const area = $("#main"); // a lista de vídeos e o Top 10 usam os mesmos controles
  area.addEventListener("click", (ev) => {
    if (pickClick(ev)) return;
    if (ev.target.closest("[data-reviewed]")) { state.showReviewed = ev.target.closest("[data-reviewed]").getAttribute("aria-expanded") !== "true"; if (!state.showReviewed && isReviewed(state.data.items.find((j) => j.id === state.sel) || {})) state.sel = null; render(); return; }
    const near = (q) => ev.target.closest(q);
    let hit;
    if ((hit = near("[data-tab]"))) { openTab(hit.dataset.tab); return; }
    if ((hit = near("[data-curve]"))) { curveClick(ev, hit); return; }
    if ((hit = near("[data-listen]"))) { openListen(hit.closest("[data-job]").dataset.job, Number(hit.dataset.listen)); return; }
    if ((hit = near("[data-goclip]"))) { goClip(hit.closest("[data-job]").dataset.job, hit.dataset.goclip); return; }
    if (phoneClick(ev)) return;
    if ((hit = near("[data-cltab]"))) { pv.tab = hit.dataset.cltab; render(); document.querySelector(`#jobs [data-cltab="${pv.tab}"]`)?.focus({ preventScroll: true }); return; }
    const row = ev.target.closest("[data-sel]");
    if (row) { selectJob(row.dataset.sel); return; }
    const go = ev.target.closest("[data-goto]");
    if (go) {
      ev.preventDefault();
      selectJob(go.dataset.goto);
      return;
    }
    const tile = ev.target.closest("[data-open]");
    if (tile && tile.closest(".cuts-top")) {
      const jobId = tile.closest("[data-job]")?.dataset.job;
      const k = tile.dataset.open && jobId ? clipKey(jobId, tile.dataset.open) : null;
      state.topOpen = k && state.topOpen !== k ? k : null;
      state.topIdx = null;
      if (state.playing && state.playing !== state.topOpen) state.playing = null;
      render();
      if (state.topOpen) document.querySelector(`.cuts-top [id="clip-${CSS.escape(state.topOpen)}"]`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    if (tile) {
      const jobId = tile.closest("[data-job]").dataset.job;
      const id = tile.dataset.open;
      state.open[jobId] = id && state.open[jobId] !== id ? id : null;
      if (state.playing && !state.playing.startsWith(`${jobId}/${id}`)) state.playing = null;
      render();
      if (id && state.open[jobId]) document.getElementById(`clip-${jobId}/${id}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    const btn = ev.target.closest("button[data-act]");
    if (btn) onAction(btn);
  });
  document.addEventListener("click", (ev) => { document.querySelectorAll(".lv-menu[open]").forEach((d) => { if (!d.contains(ev.target)) d.open = false; }); });
  // Régua do corte: arrastar as alças (início/fim) ou o trecho inteiro
  let rdrag = null;
  area.addEventListener("pointerdown", (ev) => {
    const grip = ev.target.closest(".ruler [data-drag]");
    if (!grip || grip.disabled) return;
    const ruler = grip.closest(".ruler");
    ev.preventDefault();
    const d = ruler.dataset;
    rdrag = {
      ruler, mode: grip.dataset.drag, w0: +d.w0, w1: +d.w1, dur: +d.dur, s: +d.s, e: +d.e,
      min: d.min ? +d.min : null, max: d.max ? +d.max : null, x0: ev.clientX, s0: +d.s, e0: +d.e, moved: false,
      card: ruler.closest(".clip"),
    };
    grip.setPointerCapture(ev.pointerId);
    if (grip.matches("button")) grip.focus();
  });
  area.addEventListener("pointermove", (ev) => {
    if (!rdrag) return;
    const r = rdrag, box = r.ruler.getBoundingClientRect();
    const dt = ((ev.clientX - r.x0) / box.width) * (r.w1 - r.w0);
    if (Math.abs(ev.clientX - r.x0) > 2) r.moved = true;
    const snap = (v) => Math.round(v); // passos de 1 segundo
    if (r.mode === "start") r.s = Math.min(Math.max(r.w0, snap(r.s0 + dt)), r.e - 1);
    else if (r.mode === "end") r.e = Math.max(Math.min(r.w1, snap(r.e0 + dt)), r.s + 1);
    else {
      const len = r.e0 - r.s0;
      r.s = Math.min(Math.max(r.w0, snap(r.s0 + dt)), r.w1 - len);
      r.e = r.s + len;
    }
    const pct = (t) => `${(((t - r.w0) / (r.w1 - r.w0)) * 100).toFixed(2)}%`;
    const [hs, he] = r.ruler.querySelectorAll(".h");
    hs.style.left = pct(r.s);
    he.style.left = pct(r.e);
    const sel = r.ruler.querySelector(".sel");
    sel.style.left = pct(r.s);
    sel.style.width = `calc(${pct(r.e)} - ${pct(r.s)})`;
    const q = (k) => r.card.querySelector(`[data-rl="${k}"]`);
    q("start").textContent = fmtT(r.s);
    q("end").textContent = fmtT(r.e);
    const [lt, bad] = lenText(r.e - r.s, r.min != null ? { min: r.min, max: r.max } : null);
    q("len").textContent = lt;
    q("len").classList.toggle("bad", bad);
    const fs = r.card.querySelector('input[data-f="start"]'), fe = r.card.querySelector('input[data-f="end"]');
    if (fs) fs.value = fmtT(r.s);
    if (fe) fe.value = fmtT(r.e);
  });
  const endRuler = () => {
    if (!rdrag) return;
    const r = rdrag;
    rdrag = null;
    if (r.moved && (r.s !== r.s0 || r.e !== r.e0)) setClipTimes(clipKey(r.card.dataset.job, r.card.dataset.clip), r.s, r.e);
  };
  area.addEventListener("pointerup", endRuler);
  area.addEventListener("pointercancel", endRuler);
  // Teclado nas alças: setas mudam 1 s (Shift: 5 s)
  area.addEventListener("keydown", (ev) => {
    const h = ev.target.closest?.(".ruler .h");
    if (!h || !["ArrowLeft", "ArrowRight"].includes(ev.key)) return;
    ev.preventDefault();
    const card = h.closest(".clip"), d = h.closest(".ruler").dataset;
    const step = (ev.key === "ArrowLeft" ? -1 : 1) * (ev.shiftKey ? 5 : 1);
    let s0 = +d.s, e0 = +d.e;
    if (h.dataset.drag === "start") s0 = Math.min(Math.max(0, s0 + step), e0 - 1);
    else e0 = Math.max(Math.min(+d.dur, e0 + step), s0 + 1);
    const key = clipKey(card.dataset.job, card.dataset.clip);
    setClipTimes(key, s0, e0);
    document.querySelector(`[id="clip-${CSS.escape(key)}"] .ruler .h[data-drag="${h.dataset.drag}"]`)?.focus();
  });
  // Marcar a área da câmera arrastando sobre o frame
  let drag = null;
  area.addEventListener("pointerdown", (ev) => {
    const pick = ev.target.closest(".cam-pick");
    if (!pick || pick.classList.contains("disabled")) return;
    ev.preventDefault();
    const box = pick.getBoundingClientRect();
    const pt = (e) => [Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)), Math.min(1, Math.max(0, (e.clientY - box.top) / box.height))];
    let rect = pick.querySelector(".cam-rect");
    if (!rect) { rect = document.createElement("div"); rect.className = "cam-rect"; pick.appendChild(rect); }
    drag = { pick, rect, pt, start: pt(ev), cur: null, jobId: pick.dataset.camjob };
    pick.setPointerCapture(ev.pointerId);
  });
  area.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    const [x0, y0] = drag.start, [x1, y1] = drag.pt(ev);
    drag.cur = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
    Object.assign(drag.rect.style, { left: `${drag.cur.x * 100}%`, top: `${drag.cur.y * 100}%`, width: `${drag.cur.w * 100}%`, height: `${drag.cur.h * 100}%` });
  });
  const endDrag = () => {
    if (!drag) return;
    const { cur, jobId } = drag;
    drag = null;
    if (cur && cur.w > 0.02 && cur.h > 0.02) {
      const job = state.data.items.find((x) => x.id === jobId);
      const r4 = (v) => Math.round(v * 10000) / 10000;
      state.camEdits[jobId] = { x: r4(cur.x), y: r4(cur.y), w: r4(cur.w), h: r4(cur.h), ar: Math.round((cur.w * frameAr(job) / cur.h) * 1000) / 1000 };
    }
    render();
  };
  area.addEventListener("pointerup", endDrag);
  area.addEventListener("pointercancel", endDrag);
  // Área do corte: arrastar a moldura sobre o frame
  let cdrag = null;
  area.addEventListener("pointerdown", (ev) => {
    const pick = ev.target.closest(".crop-pick");
    if (!pick || pick.classList.contains("disabled")) return;
    ev.preventDefault();
    const box = pick.getBoundingClientRect(), win = Number(pick.dataset.win);
    const el = pick.querySelector(".crop-win");
    const cur = parseFloat(el.style.left) / 100;
    const at = (e) => (e.clientX - box.left) / box.width;
    // Clicou fora da moldura: ela pula para lá (centralizada no clique)
    const grab = at(ev) >= cur && at(ev) <= cur + win ? at(ev) - cur : win / 2;
    cdrag = { pick, el, win, at, grab, card: pick.closest(".clip"), left: cur };
    const move = (e) => {
      cdrag.left = Math.min(1 - win, Math.max(0, at(e) - grab));
      el.style.left = `${cdrag.left * 100}%`;
    };
    cdrag.move = move;
    move(ev);
    pick.setPointerCapture(ev.pointerId);
  });
  area.addEventListener("pointermove", (ev) => { if (cdrag) cdrag.move(ev); });
  const endCrop = () => {
    if (!cdrag) return;
    const { card, left, win } = cdrag;
    cdrag = null;
    const x = win >= 0.999 ? 0.5 : Math.round((left / (1 - win)) * 1000) / 1000;
    const key = clipKey(card.dataset.job, card.dataset.clip);
    const job = state.data.items.find((j) => j.id === card.dataset.job);
    const c = view(job, job.clips.find((cl) => cl.id === card.dataset.clip));
    if (c.frame_mode === "keys") editClip(key, { crop_keys: setKey(sortKeys(c.crop_keys), state.kt[key] || 0, x) });
    else editClip(key, { crop_x: x });
  };
  area.addEventListener("pointerup", endCrop);
  area.addEventListener("pointercancel", endCrop);
  // Linha do tempo dos pontos: mostra o momento enquanto arrasta, redesenha ao soltar
  area.addEventListener("input", (ev) => {
    if (!ev.target.matches("[data-kt]")) return;
    const card = ev.target.closest(".clip");
    const key = clipKey(card.dataset.job, card.dataset.clip);
    state.kt[key] = Number(ev.target.value);
    card.querySelector("[data-ktv]").textContent = fmtT(state.kt[key]);
    const job = state.data.items.find((j) => j.id === card.dataset.job);
    const c = view(job, job.clips.find((cl) => cl.id === card.dataset.clip));
    const pick = card.querySelector(".crop-pick");
    if (pick) pick.querySelector(".crop-win").style.left = `${cropAt(c, state.kt[key]) * (1 - Number(pick.dataset.win)) * 100}%`;
  });
  area.addEventListener("change", (ev) => {
    if (ev.target.matches("[data-f]")) onFieldChange(ev.target);
    else if (ev.target.matches("[data-phr]")) editPhrase(ev.target);
    else if (ev.target.matches("[data-kt]")) render();
    else if (ev.target.matches("[data-fmt]")) {
      const card = ev.target.closest(".clip");
      const list = [...card.querySelectorAll("[data-fmt]:checked")].map((i) => i.dataset.fmt);
      if (!list.length) { ev.target.checked = true; toast("Escolha pelo menos um formato.", true); return; }
      editClip(clipKey(card.dataset.job, card.dataset.clip), { formats: FORMAT_ORDER.filter((f) => list.includes(f)) });
    }
  });

  // Volta de outra página: mostra os vídeos da última visita na hora e atualiza em seguida
  const cached = cacheGet("cortes");
  if (cached?.items) {
    state.data = cached;
    try { render(); } catch (_) { /* a atualização logo abaixo desenha de novo */ }
  }
  refresh(true);
  addEventListener("online", () => refresh(true));
  loadQueueVideos();
  // Relógio das etapas da análise corre a cada segundo, sem redesenhar a página
  setInterval(() => {
    document.querySelectorAll("#jobs [data-since], #scr-view [data-since]").forEach((el) => { el.textContent = fmtDur((Date.now() - Date.parse(el.dataset.since)) / 1000); });
  }, 1000);
  // Atualiza sozinho enquanto algo estiver em andamento, sem atrapalhar edição ou prévia tocando
  setInterval(() => {
    if (document.visibilityState !== "visible" || state.playing || TV.isOpen() || drag || $("#listen").open || document.querySelector(".lv-menu[open]") || rdrag || cdrag || state.twitchEdit) return;
    if ([...document.querySelectorAll("#main video")].some((v) => !v.paused && !v.ended)) return; // assistindo a um corte pronto
    if (document.activeElement?.matches?.("#jobs input:not([type=checkbox]), #jobs select, #top10 input, #top10 select, #scr-clip input:not([type=checkbox]), #scr-clip select, #cut-q")) return;
    const busy = state.data.items.some((j) => ["new", "analyzing"].includes(j.status) || ["pending", "detecting"].includes(j.cam_status) ||
      (j.clips || []).some((c) => ["approved", "rendering"].includes(c.status) ||
        ["pending", "uploading"].includes(c.fb_reel?.status) || c.titles_status === "pending" || c.original?.status === "pending"));
    if (busy || state.data.twitch_watch?.check_now) refresh(false);
  }, 20000);
}

init();
