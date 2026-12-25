"use strict";
// Peças de interface usadas pelas duas páginas: ícones, aviso (toast), datas relativas,
// selos de status, erros explicados e o menu do topo no celular.

const ICONS = {
  check: '<path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  pen: '<path d="M10.5 2.5l3 3-8 8H2.5v-3z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>',
  up: '<path d="M8 13V3M4 7l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  alert: '<path d="M8 2l6.5 11.5h-13z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8 6.5v3M8 11.6v.1" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  clock: '<circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  menu: '<path d="M2.5 4h11M2.5 8h11M2.5 12h11" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  x: '<path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  play: '<path d="M5 3.5l8 4.5-8 4.5z" fill="currentColor"/>',
  cut: '<circle cx="4" cy="12" r="2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="12" cy="12" r="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5.5 10.5L12 2M10.5 10.5L4 2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  list: '<path d="M5.5 4h8M5.5 8h8M5.5 12h8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="2.5" cy="4" r="1" fill="currentColor"/><circle cx="2.5" cy="8" r="1" fill="currentColor"/><circle cx="2.5" cy="12" r="1" fill="currentColor"/>',
  gear: '<circle cx="8" cy="8" r="2.3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  external: '<path d="M9 2.5h4.5V7M13.5 2.5L7.5 8.5M11.5 9.5v3.5h-9v-9H6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  refresh: '<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v3h-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  dots: '<circle cx="3.5" cy="8" r="1.4" fill="currentColor"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/><circle cx="12.5" cy="8" r="1.4" fill="currentColor"/>',
  trash: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  download: '<path d="M8 2.5v8M4.5 7L8 10.5 11.5 7M3 13.5h10" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  spinner: '<path d="M8 2a6 6 0 1 1-6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  dot: '<circle cx="8" cy="8" r="3" fill="currentColor"/>',
  plus: '<path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  chart: '<path d="M2.5 13.5h11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M4.5 11V8M8 11V4M11.5 11V6.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  copy: '<rect x="5" y="5" width="8.5" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M3 10.5V3.5A1 1 0 0 1 4 2.5h6.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
  grid: '<rect x="2" y="2" width="5" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="9" y="2" width="5" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="2" y="9" width="5" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="9" y="9" width="5" height="5" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/>',
  search: '<circle cx="7" cy="7" r="4.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M10.5 10.5L14 14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  left: '<path d="M10 3.5L5.5 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  right: '<path d="M6 3.5L10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  key: '<circle cx="5.5" cy="10.5" r="3" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M7.7 8.3L13.5 2.5M11 5l1.8 1.8M9.5 6.5l1.3 1.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  image: '<rect x="2" y="2.5" width="12" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="5.8" cy="6.2" r="1.3" fill="currentColor"/><path d="M2.5 12l3.8-3.6 2.5 2.3 2-1.8 3 2.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  translate: '<path d="M2 3.5h7M5.5 2v1.5M3.5 3.5c.5 2.5 2 4.3 4.5 5.5M7.5 3.5c-.5 2.5-2 4.3-4.5 5.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M8.5 14l3-7.5 3 7.5M9.6 11.5h3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
  bell: '<path d="M4 11V7.2a4 4 0 0 1 8 0V11l1 1.2H3zM6.7 13.8a1.4 1.4 0 0 0 2.6 0" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>',
  bulb: '<path d="M5.5 11.5h5M6.3 13.8h3.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M8 1.8a4.4 4.4 0 0 0-2.6 8c.4.3.6.8.6 1.2v.5h4v-.5c0-.4.2-.9.6-1.2A4.4 4.4 0 0 0 8 1.8z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>',
  film: '<rect x="2" y="2.5" width="12" height="11" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M5 2.5v11M11 2.5v11M2 6h3M2 10h3M11 6h3M11 10h3" stroke="currentColor" stroke-width="1.3"/>',
  up2: '<path d="M4 10l4-4 4 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  down: '<path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  pause: '<path d="M5 3.5v9M11 3.5v9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  wand: '<path d="M3 13L11 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M12 1.5v3M10.5 3h3M14 6.5v2M13 7.5h2M7 1.5v2M6 2.5h2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
  send: '<path d="M14 2L7 9M14 2L9.5 14 7 9 2 6.5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>',
  share: '<path d="M8 10V2.5M5 5l3-3 3 3M4.5 7.5H3v6h10v-6h-1.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  yt: '<rect x="1.5" y="3.5" width="13" height="9" rx="2.5" fill="currentColor"/><path d="M6.5 6v4l3.5-2z" fill="#fff"/>',
};

function icon(name) {
  return `<svg class="ic" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${ICONS[name] || ""}</svg>`;
}

function uiEsc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** Selo de status: cor clara + ícone + texto (não depende só da cor). */
function badgeHtml(label, cls, iconName) {
  return `<span class="badge ${cls}">${icon(iconName || "dot")}${uiEsc(label)}</span>`;
}

// ------------------------------------------------------------------ aviso (toast)
/**
 * toast("mensagem") · toast("erro", true) · toast("Excluído", { action: { label: "Desfazer", fn } })
 * Fica numa região role="status", então leitores de tela anunciam. Avisos com "Desfazer" ganham uma linha cada um e
 * convivem: o segundo não tira o primeiro. Os outros avisos aparecem um por vez, sem apagar as linhas de Desfazer.
 */
function toast(msg, opts = {}) {
  if (typeof opts === "boolean") opts = { error: opts };
  const box = document.getElementById("toast");
  if (!box) return;
  if (isOffline(msg)) { msg = OFFLINE_MSG; opts = { ...opts, error: true }; }
  else if (opts.error) msg = plainError(msg);
  if (typeof M !== "undefined") M.toastHost();
  const ms = opts.ms || (opts.action ? 8000 : 0) || Math.min(12000, Math.max(opts.error ? 7000 : 4000, String(msg).length * 70));
  if (opts.action?.label === "Desfazer") { toastUndo(box, msg, opts.action.fn, ms); return; }
  box.querySelector(".toast-one")?.remove();
  box.insertAdjacentHTML("beforeend", `<div class="toast-card toast-one${opts.error ? " error" : ""}">
      ${icon(opts.error ? "alert" : "check")}<span class="toast-msg"></span>
      ${opts.action ? `<button type="button" class="toast-action"></button>` : ""}
      <button type="button" class="toast-close" aria-label="Fechar aviso">${icon("x")}</button>
    </div>`);
  const card = box.lastElementChild;
  card.querySelector(".toast-msg").textContent = msg;
  const close = () => { clearTimeout(toast._t); card.remove(); };
  card.querySelector(".toast-close").onclick = close;
  if (opts.action) {
    const a = card.querySelector(".toast-action");
    a.textContent = opts.action.label;
    a.onclick = () => { close(); opts.action.fn(); };
  }
  clearTimeout(toast._t);
  toast._t = setTimeout(close, ms);
}

const undoRows = []; // { el, fn, timer }, do mais antigo para o mais novo
function toastUndo(box, msg, fn, ms) {
  let card = box.querySelector(".toast-undo");
  if (!card) {
    undoRows.length = 0;
    box.insertAdjacentHTML("afterbegin", `<div class="toast-card toast-undo"><div class="undo-rows"></div>
      <button type="button" class="toast-action undo-all" hidden></button></div>`);
    card = box.firstElementChild;
    card.querySelector(".undo-all").onclick = () => {
      const list = undoRows.splice(0).reverse(); // a última ação primeiro
      list.forEach((r) => clearTimeout(r.timer));
      card.remove();
      list.forEach((r) => r.fn());
      toast(`${list.length} ações desfeitas.`);
    };
  }
  const sync = () => {
    const all = card.querySelector(".undo-all");
    all.hidden = undoRows.length < 2;
    all.textContent = `Desfazer as ${undoRows.length}`;
    if (!undoRows.length) card.remove();
  };
  const el = document.createElement("div");
  el.className = "undo-row";
  el.innerHTML = `${icon("check")}<span class="toast-msg"></span><button type="button" class="toast-action">Desfazer</button>
    <button type="button" class="toast-close" aria-label="Fechar aviso">${icon("x")}</button>`;
  el.querySelector(".toast-msg").textContent = msg;
  const row = { el, fn };
  const drop = () => {
    const i = undoRows.indexOf(row);
    if (i < 0) return;
    undoRows.splice(i, 1);
    clearTimeout(row.timer);
    el.remove();
    sync();
  };
  el.querySelector(".toast-close").onclick = drop;
  el.querySelector(".toast-action").onclick = () => { drop(); fn(); };
  row.timer = setTimeout(drop, ms);
  undoRows.push(row);
  card.querySelector(".undo-rows").appendChild(el);
  sync();
}

/** "GitHub 502: Server Error" e parecidos viram uma frase em português; o que já está em português fica igual. */
function plainError(msg) {
  const text = String(msg ?? "");
  const m = text.match(/GitHub \d{3}\b.*$/s);
  if (!m) return text;
  const { title, hint } = friendlyError(m[0]);
  const lead = text.slice(0, m.index).replace(/[:\s]+$/, "");
  return `${lead ? `${lead}. ` : ""}${title === "Algo deu errado" ? "O GitHub recusou o pedido. Tente de novo em instantes" : title}. ${title === "Algo deu errado" ? "" : hint}`.trim();
}

/** Uma ação falhou: diz o que houve em português e oferece repetir. `lead` = o que não deu certo. */
function failToast(e, retry, lead = "") {
  const text = `${lead ? `${lead}: ` : ""}${e?.message ?? e}`;
  const can = retry && ![401, 403].includes(e?.status); // token errado não passa repetindo
  toast(isOffline(e) ? "Sem internet: nada foi gravado." : text, { error: true, ...(can ? { ms: 20000, action: { label: "Tentar de novo", fn: retry } } : {}) });
}

// ------------------------------------------------------------------ datas
const DAY = 86400000;

function fmtFull(iso) {
  return iso ? new Date(iso).toLocaleString("pt-BR", { dateStyle: "full", timeStyle: "short" }) : "";
}

/** "agora", "há 5 min", "há 3 h", "ontem 14:02", "há 4 dias" */
function fmtAgo(iso) {
  if (!iso) return "";
  const d = new Date(iso), diff = Date.now() - d.getTime();
  if (diff < 0) return fmtAhead(iso);
  const min = Math.round(diff / 60000);
  if (min < 1) return "agora";
  if (min < 60) return `há ${min} min`;
  const h = Math.round(min / 60);
  if (h < 24) return `há ${h} h`;
  const days = Math.round(diff / DAY);
  if (days === 1) return `ontem ${d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
  if (days < 30) return `há ${days} dias`;
  return d.toLocaleDateString("pt-BR", { dateStyle: "short" });
}

/** "hoje 20:00", "amanhã 20:00", "em 3 dias · sáb 20:00", "14/01 20:00" */
function fmtAhead(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const time = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  const start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(d) - start(new Date())) / DAY);
  if (days <= 0) return `hoje ${time}`;
  if (days === 1) return `amanhã ${time}`;
  const wd = d.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "");
  if (days < 7) return `em ${days} dias · ${wd} ${time}`;
  return `${wd} ${d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} ${time}`;
}

/** <time> com a data relativa e a completa ao passar o mouse */
function timeHtml(iso, text) {
  return `<time datetime="${uiEsc(iso)}" title="${uiEsc(fmtFull(iso))}">${uiEsc(text)}</time>`;
}

function fmtDuration(sec) {
  sec = Math.round(Number(sec) || 0);
  if (!sec) return "";
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

// ------------------------------------------------------------------ erros explicados
/** Falha de rede do próprio navegador ("Failed to fetch"): sem internet, e não um erro do GitHub. */
const isOffline = (e) => !e?.status && /Failed to fetch|NetworkError|Load failed|network error/i.test(e?.message ?? e ?? "");
const OFFLINE_MSG = "Sem internet agora. Você está vendo os dados salvos neste aparelho.";

const ERROR_RULES = [
  [/Failed to fetch|NetworkError|Load failed/i, "Sem internet", "Confira a conexão. Os dados salvos neste aparelho continuam na tela."],
  [/Login da Bilibili não configurado/i, "Falta configurar o login da Bilibili",
    "Crie o secret BILIBILI_COOKIES_JSON (ou BILIBILI_SESSDATA + BILIBILI_BILI_JCT) no GitHub. O passo a passo está no README."],
  [/-101|账号未登录|未登录|not ?logged|SESSDATA|cookie.{0,40}(expir|inv[aá]lid)/i, "O login da Bilibili expirou",
    "Atualize o cookie da Bilibili nos secrets do GitHub e clique em Tentar de novo."],
  [/VOD da Twitch indispon[ií]vel/i, "O VOD da Twitch não está disponível",
    "Confira se o VOD ainda existe (a Twitch apaga os VODs depois de 7 a 60 dias) e se ele é público, não só para inscritos."],
  [/\[twitch/i, "O download da Twitch falhou", "Tente de novo. Se continuar, abra o log para ver o motivo."],
  [/Sign in to confirm|not a bot|HTTP Error 429|Too Many Requests/i, "O YouTube bloqueou o download por enquanto",
    "Costuma passar sozinho. Tente de novo em alguns minutos."],
  [/Private video|Video unavailable|This video is private|has been removed|members-only|age-restricted|confirm your age/i,
    "O vídeo não está disponível no YouTube", "Confira se o vídeo é público, sem restrição de idade, e se o link está certo."],
  [/21070|21540|频繁|too (fast|frequent)|rate ?limit/i, "Muitos envios seguidos",
    "A Bilibili ou o GitHub limitou o ritmo. Espere alguns minutos e tente de novo."],
  [/Thumb personalizada não encontrada/i, "A thumb personalizada sumiu",
    "Envie a imagem de novo no editor (aba Thumb) e tente outra vez."],
  [/yt-dlp|arquivo de vídeo não foi encontrado|Unable to download|ERROR: \[youtube\]/i, "O download do YouTube falhou",
    "Tente de novo. Se continuar, abra o log para ver o motivo."],
  [/time(d)? ?out|ETIMEDOUT|Connection (reset|aborted)|RemoteDisconnected|ECONNRESET/i, "A conexão caiu no meio do caminho",
    "Foi uma falha de rede. Tente de novo."],
  [/GitHub 401|Bad credentials/i, "O token do GitHub não vale mais", "Abra Configurar e cole um token novo."],
  [/GitHub 403|Resource not accessible/i, "O token do GitHub não tem permissão",
    "O token precisa de Contents e Actions com leitura e escrita neste repositório."],
  [/GitHub 5\d\d/i, "O GitHub não respondeu direito", "Costuma ser passageiro. Espere um instante e tente de novo."],
  [/GitHub 409|GitHub 422|Conflito ao/i, "Outra gravação aconteceu ao mesmo tempo", "Tente de novo: a versão mais nova é lida antes de gravar."],
  [/GitHub 404/i, "Repositório não encontrado", "Confira o nome do repositório em Configurar e se o token tem acesso a ele."],
];

function friendlyError(raw) {
  const text = String(raw || "");
  for (const [re, title, hint] of ERROR_RULES) if (re.test(text)) return { title, hint };
  return { title: "Algo deu errado", hint: "Os detalhes abaixo e o log da execução mostram o motivo." };
}

/** Caixa de erro: frase em português + o texto técnico recolhido em "Ver detalhes". */
function errorHtml(raw, runUrl) {
  const { title, hint } = friendlyError(raw);
  return `<div class="err-box">
      <p class="err-title">${icon("alert")}${uiEsc(title)}</p>
      <p class="err-hint">${uiEsc(hint)}</p>
      ${raw ? `<details><summary>Ver detalhes</summary><pre class="error">${uiEsc(raw)}</pre>
        ${runUrl ? `<a href="${uiEsc(runUrl)}" target="_blank" rel="noopener">Abrir o log completo</a>` : ""}</details>` : ""}
    </div>`;
}

// ------------------------------------------------------------------ cabeçalho e ícones
function hydrateIcons(root = document) {
  root.querySelectorAll("i[data-icon]").forEach((el) => { el.outerHTML = icon(el.dataset.icon); });
}

// ------------------------------------------------------------------ dados da última visita (neste aparelho)
/** Guarda a última versão dos dados de cada página: o site abre com ela na hora, até sem internet, e atualiza em seguida. */
function cacheGet(key) {
  try { return JSON.parse(localStorage.getItem(`vitrine.c.${key}`) || "null"); } catch (_) { return null; }
}
function cachePut(key, value) {
  try { localStorage.setItem(`vitrine.c.${key}`, JSON.stringify(value)); }
  catch (_) { try { localStorage.removeItem(`vitrine.c.${key}`); } catch (e) { /* bloqueado */ } } // cheio: melhor nada do que dado velho
}
/** Apaga os dados guardados (ao tirar o token deste navegador). */
function cacheClear() {
  try { Object.keys(localStorage).filter((k) => k.startsWith("vitrine.c.")).forEach((k) => localStorage.removeItem(k)); } catch (_) { /* bloqueado */ }
  ghKept.clear();
  if (typeof caches !== "undefined") caches.delete(GH_STORE).catch(() => {});
}

// ------------------------------------------------------------------ leitura do GitHub: só baixa o que mudou
// Cada arquivo lido fica guardado com a etiqueta (ETag) da versão. Na leitura seguinte o GitHub responde "não mudou"
// (304, sem o conteúdo) e o site usa a cópia. Fica na memória e neste aparelho, para a próxima visita também ser rápida.
const GH_STORE = "vitrine-dados"; // sw.js não apaga este cache quando a versão do site muda
const ghKept = new Map(); // endereço -> { etag, body }

/** Arquivo de mais de 1 MB: o GitHub responde sem o conteúdo ("encoding": "none"). Busca o conteúdo à parte e completa. */
async function wholeFile(url, opts, body) {
  if (!/"encoding":\s*"none"/.test(body)) return body;
  let f;
  try { f = JSON.parse(body); } catch (_) { return body; }
  if (f?.encoding !== "none" || !f.sha) return body;
  const r = await fetch(url.replace(/\/contents\/.*$/, `/git/blobs/${f.sha}`), opts);
  if (!r.ok) return body;
  return JSON.stringify({ ...f, content: (await r.json()).content, encoding: "base64" });
}

async function ghFetch(url, opts = {}) {
  const get = !opts.method || opts.method === "GET";
  if (!get || !url.includes("/contents/")) return fetch(url, opts);
  const key = `${url.replace(/([?&])t=\d+&?/, "$1").replace(/[?&]$/, "")}#${opts.headers?.Accept || ""}`;
  const disk = async () => {
    try {
      const r = await (await caches.open(GH_STORE)).match(key.replace("#", "%23"));
      return r && { etag: r.headers.get("x-etag"), body: await r.text() };
    } catch (_) { return null; }
  };
  const kept = ghKept.get(key) || (await disk());
  const res = await fetch(url, kept ? { ...opts, headers: { ...opts.headers, "If-None-Match": kept.etag } } : opts);
  if (res.status === 304 && kept) {
    ghKept.set(key, kept);
    return new Response(kept.body, { status: 200 });
  }
  if (!res.ok) return res;
  const etag = res.headers.get("ETag");
  const body = await wholeFile(url, opts, await res.text());
  if (!etag) return new Response(body, { status: 200 });
  ghKept.set(key, { etag, body });
  try {
    caches.open(GH_STORE).then((c) => c.put(key.replace("#", "%23"), new Response(body, { headers: { "x-etag": etag } }))).catch(() => {});
  } catch (_) { /* sem cache neste navegador: fica só na memória */ }
  return new Response(body, { status: 200 });
}

// ------------------------------------------------------------------ a fila, em dois arquivos
// queue/queue.json tem o que ainda dá trabalho (leve: é o que o site grava a cada ação) e queue/sent.json os enviados
// já resolvidos, que só mudam quando mais um termina (o worker passa de um para o outro: worker/queue_store.py).
const SENT_PATH = "queue/sent.json";
/** Junta os dois. Se um vídeo estiver nos dois (uma gravação que parou no meio), vale o da fila. */
function joinQueue(q, sent) {
  const ids = new Set(q.items.map((i) => i.id));
  return { ...q, items: [...(sent?.items || []).filter((i) => !ids.has(i.id)), ...q.items] };
}
/** Os enviados, lidos com o `gh` da página. Sem o arquivo ainda: lista vazia. */
async function readSent(gh, branch) {
  try {
    const f = await gh(`/contents/${SENT_PATH}?ref=${branch}`);
    const bin = Uint8Array.from(atob(f.content.replace(/\s/g, "")), (c) => c.charCodeAt(0));
    const data = JSON.parse(new TextDecoder().decode(bin));
    data.items ||= [];
    return { data, sha: f.sha, size: f.size || bin.length };
  } catch (e) {
    if (e.status !== 404) throw e;
    return { data: { items: [] }, sha: null, size: 0 };
  }
}

// ------------------------------------------------------------------ copiar
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    // Sem permissão de área de transferência (http, navegador antigo): copia pelo campo escondido
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

// ------------------------------------------------------------------ mudanças feitas sem internet
// O que muda na fila ou nos cortes sem conexão fica guardado como "remendo" (só os campos que mudaram) e é
// aplicado na versão mais nova do GitHub quando a internet volta, sem passar por cima do que mudou por lá.
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const isIdList = (v) => Array.isArray(v) && v.every((x) => isObj(x) && x.id);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function diffPatch(a, b) {
  if (same(a, b)) return null;
  if (isObj(a) && isObj(b)) {
    const set = {};
    for (const k of Object.keys(b)) { const d = diffPatch(a[k], b[k]); if (d) set[k] = d; }
    return { o: set, del: Object.keys(a).filter((k) => !(k in b)) };
  }
  if (isIdList(a) && isIdList(b) && (a.length || b.length)) {
    const old = new Map(a.map((x) => [x.id, x])), ids = new Set(b.map((x) => x.id)), l = {};
    for (const x of b) if (old.has(x.id)) { const d = diffPatch(old.get(x.id), x); if (d) l[x.id] = d; }
    return { l, rm: a.filter((x) => !ids.has(x.id)).map((x) => x.id), add: b.filter((x) => !old.has(x.id)) };
  }
  return { s: b, w: a ?? null };
}
/** Devolve o valor com o remendo. Item que mudou de status no GitHub nesse meio-tempo fica como está lá (conta em `skip`). */
function applyPatch(a, p, skip = { n: 0 }) {
  if ("o" in p) {
    const out = isObj(a) ? { ...a } : {};
    for (const [k, d] of Object.entries(p.o)) out[k] = applyPatch(out[k], d, skip);
    for (const k of p.del) delete out[k];
    return out;
  }
  if ("l" in p) {
    const list = Array.isArray(a) ? a : [];
    const out = [];
    for (const x of list) {
      const st = p.l[x.id]?.o?.status;
      const moved = st && (x.status ?? null) !== st.w && x.status !== st.s;
      if (p.rm.includes(x.id)) { if (x.status === "uploading") { skip.n++; out.push(x); } }
      else if (p.l[x.id] && !moved) out.push(applyPatch(x, p.l[x.id], skip));
      else { if (moved) skip.n++; out.push(x); }
    }
    for (const x of p.add) if (!out.some((y) => y.id === x.id)) out.push(x);
    return out;
  }
  return p.s;
}

const SKIP_RX = / \[skip ci\]$/;
/** Caixa de saída de um arquivo do repositório (fila ou cortes). */
function makeOutbox(key) {
  const K = `vitrine.saida.${key}`;
  const read = () => { try { return JSON.parse(localStorage.getItem(K) || "[]"); } catch (_) { return []; } };
  const write = (list) => { if (list.length) localStorage.setItem(K, JSON.stringify(list)); else localStorage.removeItem(K); };
  return {
    size: () => read().length,
    /** Guarda a diferença entre `before` e `after`. */
    add(before, after, message) { const p = diffPatch(before, after); if (p) write([...read(), { p, message }]); },
    apply(data) { return read().reduce((d, x) => applyPatch(d, x.p), data); },
    /** Manda tudo com `mutate(fn, mensagem)`; só esvazia depois de gravar. Devolve quantas foram e quantas não couberam mais. */
    async flush(mutate) {
      const list = read();
      if (!list.length) return null;
      const skip = { n: 0 };
      await mutate((d) => { skip.n = 0; for (const x of list) Object.assign(d, applyPatch(d, x.p, skip)); },
        // " [skip ci]" (não ligar o servidor) só vale se nenhuma das mudanças precisar dele
        [...new Set(list.map((x) => x.message.replace(SKIP_RX, "")))].join(" + ").slice(0, 190) + (list.every((x) => SKIP_RX.test(x.message)) ? " [skip ci]" : ""));
      write(read().slice(list.length));
      return { sent: list.length, skipped: skip.n };
    },
  };
}
const OUTBOX_MSG = "Sem internet. Guardei a mudança neste aparelho e mando sozinho quando a conexão voltar.";

// ------------------------------------------------------------------ ponto na engrenagem quando uma conexão pede atenção
/** level: "ok" | "warn" | "bad". Guardado no navegador para as outras páginas mostrarem o ponto também. */
function markHealth(level) {
  if (level) { try { localStorage.setItem("vitrine.health", level); } catch (_) { /* bloqueado */ } }
  else { try { level = localStorage.getItem("vitrine.health") || "ok"; } catch (_) { level = "ok"; } }
  document.querySelectorAll('.pages #btn-settings, .pages a[href$="#configurar"], .nav-more > summary').forEach((el) => {
    el.classList.toggle("alert-dot", level === "warn" || level === "bad");
    el.classList.toggle("bad", level === "bad");
    el.title = level === "bad" ? "Uma conexão parou de funcionar" : level === "warn" ? "Uma conexão pede atenção" : "";
  });
}

function initHeader() {
  hydrateIcons();
  markHealth();
  // Traço da aba atual: um elemento próprio, para deslizar até a aba nova ao trocar de página
  // (página de dentro de Criar ou Mais: o traço fica no nome do menu)
  const page = document.querySelector('.pages a[aria-current="page"]');
  const menus = [...document.querySelectorAll(".pages .nav-menu")];
  const cur = page?.closest(".nav-menu")?.querySelector("summary") || page;
  if (cur && !cur.querySelector(".tab-ul")) cur.insertAdjacentHTML("beforeend", '<span class="tab-ul" aria-hidden="true"></span>');
  cur?.classList.add("cur");
  // Criar e Mais: um aberto por vez; tocar fora, escolher ou Esc fecha
  document.addEventListener("click", (e) => {
    for (const d of menus) if (d.open && (!d.contains(e.target) || e.target.closest(".nav-pop a, .nav-pop button"))) d.open = false;
  });
  document.addEventListener("keydown", (e) => {
    const d = e.key === "Escape" && menus.find((x) => x.open);
    if (d) { d.open = false; d.querySelector("summary").focus(); }
  });
}

initHeader();
