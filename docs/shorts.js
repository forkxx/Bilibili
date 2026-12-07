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
  ready: ["Pronto", "done", "check"],
  error: ["Erro", "error", "alert"],
};
const CLIP_STATUS = {
  suggested: ["Sugerido", "draft", "pen"],
  approved: ["Aprovado", "ready", "check"],
  rendering: ["Gerando", "busy", "spinner"],
  done: ["Pronto", "done", "check"],
  rejected: ["Descartado", "info", "x"],
  error: ["Erro", "error", "alert"],
};

const $ = (s, el = document) => el.querySelector(s);
const state = { repo: "", token: "", data: { items: [] }, sha: null, edits: {}, playing: null, open: {}, camEdits: {} };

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

const clipKey = (jobId, clipId) => `${jobId}/${clipId}`;

/** Corte com as edições ainda não salvas aplicadas */
function view(job, clip) {
  return { ...clip, ...(state.edits[clipKey(job.id, clip.id)] || {}) };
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

async function loadJobs() {
  try {
    const f = await gh(`/contents/${JOBS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const changed = f.sha !== state.sha;
    state.data = JSON.parse(b64decodeUtf8(f.content));
    state.data.items ||= [];
    state.sha = f.sha;
    cachePut("cortes", state.data);
    return changed;
  } catch (e) {
    if (e.status !== 404) throw e;
    state.data = { items: [] };
    const changed = state.sha !== "";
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

async function loadQueueVideos() {
  try {
    const f = await gh(`/contents/${QUEUE_PATH}?ref=${BRANCH}`);
    const items = JSON.parse(b64decodeUtf8(f.content)).items || [];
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
    const x = (c.start / dur) * w, cw = Math.max(2, ((c.end - c.start) / dur) * w);
    const cls = CLIP_STATUS[c.status]?.[1] || "draft";
    return `<rect class="mark ${cls}" x="${x.toFixed(1)}" y="0" width="${cw.toFixed(1)}" height="${h}" data-jump="${esc(c.id)}"><title>${fmtT(c.start)}–${fmtT(c.end)}</title></rect>`;
  }).join("");
  const used = new Set((job.clips || []).filter((c) => c.status !== "rejected").map((c) => CLIP_STATUS[c.status]?.[1] || "draft"));
  const chat = job.chat_curve || [];
  const chatPts = chat.length ? chat.map((v, i) => `${((i + 0.5) / chat.length * w).toFixed(1)},${(h - (v / 100) * (h - 4)).toFixed(1)}`).join(" ") : "";
  const key = [["draft", "sugerido"], ["ready", "aprovado"], ["busy", "gerando"], ["done", "pronto"], ["error", "erro"]]
    .filter(([k]) => used.has(k)).map(([k, l]) => `<span><i class="sw ${k}"></i>${l}</span>`).join("")
    + (chatPts ? `<span><i class="ln"></i>interesse geral</span><span><i class="ln chat"></i>chat da live${job.chat_total ? ` (${Number(job.chat_total).toLocaleString("pt-BR")} mensagens)` : ""}</span>` : "");
  return `<svg class="curve" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img"
      aria-label="Gráfico de interesse ao longo do vídeo, com os cortes marcados">${marks}
    ${chatPts ? `<polyline class="chat" points="${chatPts}" />` : ""}<polyline points="${pts}" /></svg>
    <div class="row space muted small"><span>0:00</span><span>Interesse ao longo do vídeo</span><span>${fmtT(dur)}</span></div>
    ${key ? `<div class="curve-key small" aria-label="Legenda">${key}</div>` : ""}`;
}

function previewBox(job, c) {
  const thumb = thumbOf(job);
  const W = PREVIEW_W, H = Math.round(W * 16 / 9);
  const cx = Number(c.crop_x ?? 0.5);
  const key = clipKey(job.id, c.id);
  const playing = state.playing === key;
  let inner;
  const src = playing ? embedSrc(job, c) : "";
  const media = (style) => playing
    ? `<iframe src="${esc(src)}" style="${style}" allow="autoplay; encrypted-media" allowfullscreen></iframe>`
    : `<img src="${esc(thumb)}" style="${style}" alt="">`;
  const cam = camOf(job);
  if (c.layout === "cam" && cam) {
    // Câmera em cima (recorte da webcam) e gameplay em tela cheia embaixo
    const far = frameAr(job);
    const img = frameUrl(job) || thumbOf(job, "mqdefault");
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
  const subStyle = c.layout === "cam" && cam ? ` style="top:${Math.round(H * camTopShare(cam)) + 40}px;bottom:auto"` : "";
  const sub = c.subs ? `<div class="subline"${subStyle}>LEGENDA AQUI</div>` : "";
  return `<div class="preview" style="width:${W}px;height:${H}px">${inner}${playing ? "" : sub}
    ${playing ? "" : `<button class="play" data-act="play" title="Ver o trecho" aria-label="Ver o trecho ${isTwitch(job) ? "na Twitch" : "no YouTube"}">${icon("play")}</button>`}</div>`;
}

/** Texto pronto para colar no TikTok, Reels, Kwai ou Shorts. */
function captionFor(job, clip) {
  let title = (clip.title || "").trim();
  if (/^Corte( manual)? [\d:]+$/.test(title)) title = "";
  return [title || job.yt?.title || "", `Vídeo completo: ${job.url}`].filter(Boolean).join("\n\n");
}

const REEL_STATUS = {
  pending: ["Reel: na fila", "ready", "clock"],
  uploading: ["Reel: enviando", "busy", "up"],
  done: ["Reel publicado", "done", "check"],
  error: ["Reel: erro", "error", "alert"],
};

/** Baixar, copiar legenda e publicar como Reel: só para cortes prontos. */
function postHtml(c) {
  if (c.status !== "done" || !c.file_url) return "";
  const r = c.fb_reel || {};
  const [label, cls, ic] = REEL_STATUS[r.status] || [];
  let reel = `<button class="ghost small" data-act="reel" title="Publica na sua Página do Facebook como Reel">${icon("up")}Publicar como Reel</button>`;
  if (r.status === "error") reel = `${badgeHtml(label, cls, ic)}<button class="ghost small" data-act="reel">${icon("refresh")}Tentar Reel de novo</button>`;
  else if (r.status) reel = `${badgeHtml(label, cls, ic)}${r.status === "done" && r.url ? ` <a href="${esc(r.url)}" target="_blank" rel="noopener">Ver no Facebook</a>` : ""}`;
  return `<div class="post-box">
      <p class="muted small">Pronto para TikTok, Reels, Kwai e Shorts</p>
      <a class="btn primary small" href="${esc(c.file_url)}" download>${icon("download")}Baixar MP4${c.file_size ? ` <span class="sz">${(c.file_size / 1e6).toFixed(0)} MB</span>` : ""}</a>
      <button class="ghost small" data-act="caption">${icon("copy")}Copiar legenda</button>
      <div class="reel">${reel}</div>
      ${r.status === "error" ? errorHtml(`Facebook: ${r.error || ""}`, r.run_url) : ""}
    </div>`;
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
  if (st === "done" && job.cam) status = job.cam_source === "manual" ? "Área marcada por você." : "Câmera encontrada automaticamente. Confira o recorte.";
  if (st === "error" && job.cam_error) status += ` ${job.cam_error}`;
  if (st === "pending" && job.cam_error) status = job.cam_error;
  const searching = ["pending", "detecting"].includes(st);
  const pct = (v) => `${(v * 100).toFixed(2)}%`;
  return `<div class="cam-edit">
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

function clipCard(job, clip) {
  const c = view(job, clip);
  const key = clipKey(job.id, clip.id);
  const dirty = !!state.edits[key] || (c.layout === "cam" && !!state.camEdits[job.id]);
  const [label, cls, ic] = CLIP_STATUS[c.status] || [c.status, "draft", "dot"];
  const dur = (c.end - c.start);
  const busy = ["approved", "rendering"].includes(c.status);
  const r = clip.rendered;
  const outdated = c.status === "done" && r && (["start", "end", "layout", "crop_x", "zoom", "subs"].some((k) => (r[k] ?? null) !== (c[k] ?? null)) ||
    (c.layout === "cam" && !sameCam(r.cam, camOf(job))));
  const showVideo = c.status === "done" && c.file_url && state.playing !== key;
  return `
    <article class="clip ${c.status === "rejected" ? "rejected" : ""}" id="clip-${esc(key)}" data-job="${esc(job.id)}" data-clip="${esc(clip.id)}">
      <div class="clip-media">
        ${showVideo ? `<video src="${esc(c.file_url)}" controls preload="metadata" playsinline style="width:${PREVIEW_W}px"></video>` : previewBox(job, c)}
        ${postHtml(c)}
        ${showVideo ? `<button class="ghost small" data-act="play">Ver ${isTwitch(job) ? "na Twitch" : "no YouTube"} (prévia da edição)</button>` : ""}
      </div>
      <div class="clip-body">
        <div class="row space">
          <span>${badgeHtml(label, cls, ic)} ${c.manual ? `<span class="muted small">manual</span>` : ""}</span>
          <span class="muted small">${c.score != null ? `nota ${c.score}` : ""}</span>
        </div>
        <h3>${fmtT(c.start)} – ${fmtT(c.end)} <span class="muted small">(${dur.toFixed(0)} s)</span></h3>
        <div class="chips">${(c.reasons || []).map((x) => `<span class="chip">${esc(x)}</span>`).join("")}</div>
        ${c.step ? `<p class="muted small">${esc(c.step)}${c.run_url ? ` · <a href="${esc(c.run_url)}" target="_blank" rel="noopener">log</a>` : ""}</p>` : ""}
        ${c.status === "error" ? errorHtml(c.error, c.run_url) : ""}
        ${c.text ? `<p class="quote small">“${esc(c.text)}”</p>` : ""}
        <label>Título (para você se organizar)
          <input data-f="title" value="${esc(c.title)}" ${busy ? "disabled" : ""}>
        </label>
        ${rulerHtml(job, c, busy)}
        <div class="grid3">
          <label>Início <input data-f="start" value="${fmtT(c.start)}" ${busy ? "disabled" : ""}></label>
          <label>Fim <input data-f="end" value="${fmtT(c.end)}" ${busy ? "disabled" : ""}></label>
          <label>Formato
            <select data-f="layout" ${busy ? "disabled" : ""}>
              <option value="cam" ${c.layout === "cam" ? "selected" : ""}>Tela cheia + câmera em cima</option>
              <option value="crop" ${c.layout === "crop" ? "selected" : ""}>Tela cheia (corta as laterais)</option>
              <option value="blur" ${!["crop", "cam"].includes(c.layout) ? "selected" : ""}>Vídeo inteiro + fundo desfocado</option>
            </select>
          </label>
        </div>
        ${c.layout === "cam" ? camEditor(job, busy) : ""}
        <div class="grid3">
          <label>${c.layout === "cam" ? "Posição do jogo" : "Posição horizontal"} <input data-f="crop_x" type="range" min="0" max="100" value="${Math.round((c.crop_x ?? 0.5) * 100)}" ${busy ? "disabled" : ""}></label>
          <label class="${["crop", "cam"].includes(c.layout) ? "hidden" : ""}">Zoom <input data-f="zoom" type="range" min="100" max="250" step="5" value="${Math.round((c.zoom || 1) * 100)}" ${busy ? "disabled" : ""}></label>
          <label class="inline"><input type="checkbox" data-f="subs" ${c.subs ? "checked" : ""} ${busy ? "disabled" : ""}> Legenda automática</label>
        </div>
        <div class="row wrap">
          ${c.status === "rejected" ? `<button class="ghost small" data-act="restore">Restaurar</button>` : ""}
          ${["suggested", "error"].includes(c.status) ? `<button class="primary small" data-act="approve">${icon("check")}Aprovar e gerar</button>` : ""}
          ${c.status === "done" ? `<button class="${outdated || dirty ? "primary" : "ghost"} small" data-act="approve">Gerar de novo${outdated || dirty ? " com as mudanças" : ""}</button>` : ""}
          ${dirty && !busy ? `<button class="ghost small" data-act="save">Salvar</button><button class="ghost small" data-act="discard-edits">Desfazer</button>` : ""}
          ${["suggested", "error", "done"].includes(c.status) ? `<button class="ghost small danger" data-act="reject">Descartar</button>` : ""}
          ${c.status === "approved" ? `<button class="ghost small" data-act="unapprove">Cancelar</button>` : ""}
        </div>
      </div>
    </article>`;
}

/** Miniatura 9:16 de um corte na grade. */
function clipTile(job, clip, open) {
  const c = view(job, clip);
  const thumb = thumbOf(job);
  const [label, cls, ic] = CLIP_STATUS[c.status] || [c.status, "draft", "dot"];
  const pos = Math.round((c.crop_x ?? 0.5) * 100);
  const desc = c.title && !/^Corte manual/.test(c.title) ? c.title : (c.reasons || [])[0] || "";
  return `<button type="button" class="clip-tile ${c.status === "rejected" ? "rejected" : ""}" data-open="${esc(clip.id)}" aria-expanded="${open}"
      aria-label="Corte de ${fmtT(c.start)} a ${fmtT(c.end)}, ${esc(label)}${c.score != null ? `, nota ${c.score}` : ""}">
      ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" style="object-position:${pos}% center">` : ""}
      ${c.score != null ? `<span class="t-score">${esc(c.score)}</span>` : ""}
      <span class="t-st">${badgeHtml(label, cls, ic)}</span>
      <span class="t-info"><b>${fmtT(c.start)}–${fmtT(c.end)}</b><span>${esc(desc)}</span></span>
    </button>`;
}

/** Cortes em grade; o editor completo abre só para o corte escolhido. */
function clipsHtml(job, clips) {
  if (!clips.length) return job.status === "ready" ? `<p class="muted">Nenhum corte para mostrar.</p>` : "";
  let openId = state.open[job.id];
  if (openId === undefined || (openId && !clips.some((c) => c.id === openId))) openId = clips[0].id;
  const open = clips.find((c) => c.id === openId);
  return `<div class="clip-grid">${clips.map((c) => clipTile(job, c, c.id === openId)).join("")}</div>
    ${open ? `<div class="clip-open"><div class="clip-open-head"><span>Editando o corte ${fmtT(view(job, open).start)}–${fmtT(view(job, open).end)}</span>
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

function jobCard(job) {
  const [label, cls, ic] = JOB_STATUS[job.status] || [job.status, "draft", "dot"];
  const thumb = thumbOf(job, "mqdefault");
  const showRejected = $("#show-rejected").checked;
  const clips = (job.clips || []).filter((c) => showRejected || c.status !== "rejected");
  const order = { rendering: 0, approved: 1, done: 2, error: 3, suggested: 4, rejected: 5 };
  clips.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || (b.score ?? -1) - (a.score ?? -1));
  const signals = { heatmap: "mais assistidos", audio: "áudio", transcricao: "transcrição", transcricao_parcial: "transcrição dos melhores trechos",
    chat: "chat da live", clips: "clipes da Twitch" };
  const info = [];
  if (job.step && !(job.status === "analyzing" && job.stages?.length)) info.push(esc(job.step));
  if (job.signals) info.push("sinais: " + job.signals.map((s) => signals[s] || s).join(", "));
  if (job.yt && job.status === "ready" && !job.yt.has_heatmap && !isTwitch(job)) info.push("sem gráfico de mais assistidos (vídeo novo ou com poucas views)");
  if (job.run_url && job.status === "analyzing") info.push(`<a href="${esc(job.run_url)}" target="_blank" rel="noopener">log</a>`);
  return `
    <section class="card job" id="job-${esc(job.id)}" data-job="${esc(job.id)}">
      <div class="job-head">
        <div class="thumb${thumb ? "" : " noimg"}">
          ${thumb ? `<img src="${esc(thumb)}" alt="" onerror="this.parentNode.classList.add('noimg')">` : ""}
          ${job.yt?.duration ? `<span class="dur"><span class="sr-only">Duração </span>${fmtT(job.yt.duration)}</span>` : ""}
        </div>
        <div class="body">
          <div class="row space">
            ${badgeHtml(label, cls, ic)}
            <span class="muted small">${job.created_at ? `Adicionado ${timeHtml(job.created_at, fmtAgo(job.created_at))}` : ""}</span>
          </div>
          <h3 class="clamp"><a href="${esc(job.url)}" target="_blank" rel="noopener">${esc(job.yt?.title || job.url)}</a></h3>
          <p class="muted small">${info.join(" · ")}</p>
          ${job.status === "error" ? errorHtml(job.error, job.run_url) : ""}
          ${stagesHtml(job)}
          <div class="row wrap">
            ${["ready", "error"].includes(job.status) ? `<button class="ghost small" data-act="reanalyze">Analisar de novo</button>` : ""}
            ${job.yt?.duration ? `<button class="ghost small" data-act="manual">${icon("plus")}Corte manual</button>` : ""}
            ${(() => {
              const n = (job.clips || []).filter((c) => c.status === "done" && c.file_url).length;
              return n > 1 ? `<button class="ghost small" data-act="download-all">${icon("download")}Baixar os ${n} cortes prontos</button>` : "";
            })()}
            <button class="ghost small danger" data-act="delete-job">${icon("trash")}Excluir</button>
          </div>
        </div>
      </div>
      ${curveSvg(job)}
      ${clipsHtml(job, clips)}
    </section>`;
}

function render() {
  const items = [...state.data.items].reverse();
  $("#jobs").setAttribute("aria-busy", "false");
  $("#jobs").innerHTML = items.length ? items.map(jobCard).join("") :
    `<div class="card empty"><svg viewBox="0 0 84 62" aria-hidden="true"><rect x="4" y="8" width="76" height="48" rx="11" fill="#fb7299" opacity=".18"/>
      <rect x="30" y="12" width="24" height="40" rx="5" fill="var(--card)" stroke="#fb7299" stroke-width="2"/><path d="M38 26l9 6-9 6z" fill="#00aeec"/></svg>
      <b>Nenhum vídeo analisado ainda</b><p class="muted">Cole um link do YouTube ou de um VOD da Twitch acima e clique em Analisar.</p>
      <button class="primary small" data-act="focus-add">${icon("plus")}Colar um link</button></div>`;
  // Veio da fila com "Checar cortes": rola até o vídeo uma vez
  if (!state.jumped && location.hash.startsWith("#job-")) {
    const el = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (el) {
      state.jumped = true;
      el.classList.add("highlight");
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }
}

// ------------------------------------------------------------------ actions
async function refresh(force = true) {
  try {
    const changed = await loadJobs();
    if (force || changed) render();
    loadRuns();
  } catch (e) {
    const f = friendlyError(e.message);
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
  const count = Math.min(30, Math.max(1, Number($("#add-count").value) || 8));
  let min = Math.max(5, Number($("#add-min").value) || 20);
  let max = Math.min(180, Number($("#add-max").value) || 60);
  if (min > max) [min, max] = [max, min];
  $("#add-btn").disabled = true;
  try {
    await mutate((d) => {
      d.items.push({ id: newId(), url, status: "new", options: { count, min, max }, created_at: new Date().toISOString(), clips: [] });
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

async function saveClip(jobId, clipId, extra, message) {
  const key = clipKey(jobId, clipId);
  const edits = state.edits[key] || {};
  const [job, clip] = findClip(state.data, jobId, clipId);
  if (job && clip) {
    const err = validateEdits(job, clip);
    if (err && (extra.status === "approved" || Object.keys(edits).length)) { toast(err, true); return; }
  }
  try {
    await mutate((d) => {
      const [, cur] = findClip(d, jobId, clipId);
      if (!cur) throw new Error("Esse corte foi removido.");
      if (cur.status === "rendering") throw new Error("Esse corte está sendo gerado agora; espere terminar.");
      Object.assign(cur, edits, extra);
      const camEdit = state.camEdits[jobId];
      if (camEdit && (cur.layout === "cam")) {
        const j = d.items.find((x) => x.id === jobId);
        Object.assign(j, { cam: camEdit, cam_source: "manual", cam_status: "done" });
      }
    }, message);
    delete state.edits[key];
    if (findClip(state.data, jobId, clipId)[1]?.layout === "cam") delete state.camEdits[jobId];
    render();
  } catch (e) {
    toast(e.message, true);
  }
}

async function onAction(btn) {
  const act = btn.dataset.act;
  const jobEl = btn.closest("[data-job]");
  const clipEl = btn.closest(".clip");
  const jobId = jobEl?.dataset.job;
  const clipId = clipEl?.dataset.clip;
  const key = clipId ? clipKey(jobId, clipId) : null;
  switch (act) {
    case "play":
      state.playing = state.playing === key ? null : key;
      render();
      break;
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
    case "approve":
      await saveClip(jobId, clipId, { status: "approved", error: null, step: null, next_try_at: null, yt_blocks: 0 }, `shorts: aprovar ${jobId}/${clipId}`);
      toast("Aprovado. O vídeo fica pronto em alguns minutos.");
      break;
    case "save":
      await saveClip(jobId, clipId, {}, `shorts: editar ${jobId}/${clipId}`);
      toast("Salvo.");
      break;
    case "discard-edits":
      delete state.edits[key];
      render();
      break;
    case "reject":
      await saveClip(jobId, clipId, { status: "rejected" }, `shorts: descartar ${jobId}/${clipId}`);
      break;
    case "restore": {
      const [, clip] = findClip(state.data, jobId, clipId);
      await saveClip(jobId, clipId, { status: clip?.file_url ? "done" : "suggested" }, `shorts: restaurar ${jobId}/${clipId}`);
      break;
    }
    case "unapprove":
      await saveClip(jobId, clipId, { status: "suggested" }, `shorts: cancelar ${jobId}/${clipId}`);
      break;
    case "reanalyze":
      try {
        await mutate((d) => {
          const j = d.items.find((x) => x.id === jobId);
          if (j) Object.assign(j, { status: "new", error: null, step: null, next_try_at: null, yt_blocks: 0 });
        }, `shorts: analisar de novo ${jobId}`);
        toast("Vai analisar de novo. Cortes aprovados e prontos são mantidos.");
      } catch (e) { toast(e.message, true); }
      break;
    case "manual":
      try {
        await mutate((d) => {
          const j = d.items.find((x) => x.id === jobId);
          if (!j) return;
          j.clips ||= [];
          let n = j.clips.length + 1;
          while (j.clips.some((c) => c.id === `m${n}`)) n++;
          j.clips.push({ id: `m${n}`, start: 0, end: 30, status: "suggested", manual: true, title: `Corte manual ${n}`,
            layout: j.cam ? "cam" : "crop", crop_x: 0.5, subs: true, reasons: ["Adicionado por você"] });
        }, `shorts: corte manual ${jobId}`);
        toast("Corte manual adicionado. Ajuste início e fim e aprove.");
      } catch (e) { toast(e.message, true); }
      break;
    case "save-cam":
    case "cam-auto": {
      const job = state.data.items.find((x) => x.id === jobId);
      const cam = act === "save-cam" ? state.camEdits[jobId] : job?.cam_auto;
      if (!cam) break;
      try {
        await mutate((d) => {
          const j = d.items.find((x) => x.id === jobId);
          if (j) Object.assign(j, { cam, cam_source: act === "save-cam" ? "manual" : "auto", cam_status: "done" });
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
      $("#add-url").focus();
      break;
    case "caption": {
      const [job, clip] = findClip(state.data, jobId, clipId);
      if (!clip) break;
      try {
        await navigator.clipboard.writeText(captionFor(job, clip));
        toast("Legenda copiada. Cole no TikTok, Reels ou Kwai junto com o vídeo.");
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
    case "download-all": {
      const job = state.data.items.find((x) => x.id === jobId);
      const files = (job?.clips || []).filter((c) => c.status === "done" && c.file_url);
      toast(`Baixando ${files.length} cortes. Se o navegador perguntar, permita vários downloads.`);
      for (const c of files) {
        const a = document.createElement("a");
        a.href = c.file_url;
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
      let removed = null, index = -1;
      try {
        await mutate((d) => {
          index = d.items.findIndex((x) => x.id === jobId);
          if (index >= 0) [removed] = d.items.splice(index, 1);
        }, `shorts: excluir ${jobId}`);
        if (removed) {
          toast("Análise excluída.", {
            action: {
              label: "Desfazer",
              fn: () => mutate((d) => {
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

function onFieldChange(input) {
  const clipEl = input.closest(".clip");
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
  else if (f === "subs") v = input.checked;
  else v = input.value;
  state.edits[key] = { ...(state.edits[key] || {}), [f]: v, ...(f === "layout" ? { layout_set: true } : {}) };
  if (state.playing === key && ["start", "end"].includes(f)) state.playing = null;
  render();
}

// ------------------------------------------------------------------ init
function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || "";
  state.token = localStorage.getItem("yt2bili.token") || "";
  const ok = !!(state.repo && state.token);
  $("#need-token").classList.toggle("hidden", ok);
  $("#add").classList.toggle("hidden", !ok);
  $("#jobs-wrap").classList.toggle("hidden", !ok);
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  if (!ok) return;

  $("#add-btn").onclick = addJob;
  $("#btn-refresh").onclick = () => refresh(true);
  $("#show-rejected").onchange = render;
  $("#btn-run").onclick = async () => {
    try {
      await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
      toast("Processamento disparado. Começa em alguns segundos.");
      setTimeout(loadRuns, 4000);
    } catch (e) { toast(e.message, true); }
  };
  $("#jobs").addEventListener("click", (ev) => {
    const jump = ev.target.closest("[data-jump]");
    if (jump) {
      const jobId = jump.closest("[data-job]").dataset.job;
      state.open[jobId] = jump.dataset.jump;
      render();
      document.getElementById(`clip-${jobId}/${jump.dataset.jump}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    const tile = ev.target.closest("[data-open]");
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
  // Régua do corte: arrastar as alças (início/fim) ou o trecho inteiro
  let rdrag = null;
  $("#jobs").addEventListener("pointerdown", (ev) => {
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
  $("#jobs").addEventListener("pointermove", (ev) => {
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
  $("#jobs").addEventListener("pointerup", endRuler);
  $("#jobs").addEventListener("pointercancel", endRuler);
  // Teclado nas alças: setas mudam 1 s (Shift: 5 s)
  $("#jobs").addEventListener("keydown", (ev) => {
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
  $("#jobs").addEventListener("pointerdown", (ev) => {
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
  $("#jobs").addEventListener("pointermove", (ev) => {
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
  $("#jobs").addEventListener("pointerup", endDrag);
  $("#jobs").addEventListener("pointercancel", endDrag);
  $("#jobs").addEventListener("change", (ev) => {
    if (ev.target.matches("[data-f]")) onFieldChange(ev.target);
  });

  // Volta de outra página: mostra os vídeos da última visita na hora e atualiza em seguida
  const cached = cacheGet("cortes");
  if (cached?.items) {
    state.data = cached;
    try { render(); } catch (_) { /* a atualização logo abaixo desenha de novo */ }
  }
  refresh(true);
  loadQueueVideos();
  // Relógio das etapas da análise corre a cada segundo, sem redesenhar a página
  setInterval(() => {
    document.querySelectorAll("#jobs [data-since]").forEach((el) => { el.textContent = fmtDur((Date.now() - Date.parse(el.dataset.since)) / 1000); });
  }, 1000);
  // Atualiza sozinho enquanto algo estiver em andamento, sem atrapalhar edição ou prévia tocando
  setInterval(() => {
    if (document.visibilityState !== "visible" || state.playing || rdrag) return;
    if (document.activeElement?.matches?.("#jobs input, #jobs select")) return;
    if (Object.keys(state.camEdits).length) return;
    const busy = state.data.items.some((j) => ["new", "analyzing"].includes(j.status) || ["pending", "detecting"].includes(j.cam_status) ||
      (j.clips || []).some((c) => ["approved", "rendering"].includes(c.status) ||
        ["pending", "uploading"].includes(c.fb_reel?.status)));
    if (busy) refresh(false);
  }, 20000);
}

init();
