"use strict";
// Cortes no celular: lista dos vídeos analisados, os cortes de um vídeo por vez e a edição em tela cheia,
// com a prévia fixa e as abas (cortes-tela.js).
// Usa as funções e o estado de shorts.js (carregado depois) e as camadas de mobile.js.

const pv = { view: null, clip: null, tab: "trecho", offView: null, offClip: null }; // view: "top", "saved", "approved", "rejected" ou id do vídeo

const toReview = (job) => (job.clips || []).filter(isWaiting).length;

function phoneJobRow(job) {
  const [label, cls, ic] = JOB_STATUS[job.status] || [job.status, "draft", "dot"];
  const thumb = thumbOf(job, "mqdefault");
  const kept = (job.clips || []).filter(isSaved).length;
  const n = toReview(job), done = (job.clips || []).filter((c) => c.status === "done").length;
  const busy = (job.clips || []).filter((c) => ["approved", "rendering"].includes(c.status)).length;
  const left = vodDaysLeft(job);
  const bits = [];
  if (job.status !== "ready") bits.push(badgeHtml(label, cls, ic));
  if (n) bits.push(`<b class="jr-n">${n} para revisar</b>`);
  if (kept) bits.push(`<span>${kept} salvo${kept === 1 ? "" : "s"}</span>`);
  if (busy) bits.push(`<span>${busy} gerando</span>`);
  if (done) bits.push(`<span>${done} pronto${done === 1 ? "" : "s"}</span>`);
  if (left != null && left < 2) bits.push(`<span class="vod-left soon">${left <= 0 ? "VOD já saiu do ar" : "VOD sai do ar em breve"}</span>`);
  if (!bits.length) bits.push("<span>Tudo revisado</span>");
  return `<button type="button" class="job-row" data-view="${esc(job.id)}" id="job-${esc(job.id)}">
      <span class="thumb${thumb ? "" : " noimg"}">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">` : ""}
        ${job.yt?.duration ? `<span class="dur">${fmtT(job.yt.duration)}</span>` : ""}</span>
      <span class="ms-l"><b class="clamp">${esc(liveName(job))}</b><small class="jr-w">${esc(liveWhen(job))}</small><small class="jr-m">${bits.join("")}</small></span>${icon("right")}</button>`;
}

/** Grade de cortes de um vídeo (ou o Top 10), sem editor dentro. */
function phoneViewHtml() {
  if (MIXED.includes(pv.view)) {
    const v = pv.view, saved = v === "saved", approved = v === "approved", list = mixedClips(v);
    const head = `${screenHead(mixedTitle(v))}<div class="scr-body">${v === "top" ? "" : `<nav class="cut-tabs" aria-label="Cortes por situação">${tabsHtml()}</nav>`}`;
    if (v === "rejected") return `${head}${rejectedHtml(list)}</div>`;
    return `${head}${approved ? queueHtml() : ""}${approved ? (list.length ? approvedIntro() : "") : saved ? (list.length ? savedIntro() : "") : `<p class="muted small">As notas mais altas entre os cortes que faltam revisar.</p>${TV.button("top", "Tocar o Top 10")}`}
      ${pickTools(list)}${list.length ? `<div class="clip-grid">${list.map(([job, clip]) => `<div class="top-item" data-job="${esc(job.id)}">${clipTile(job, clip, false)}${clipSource(job, saved)}</div>`).join("")}</div>`
        : `<p class="muted">${approved ? "Nenhum corte pronto ainda." : saved ? "Nenhum corte salvo." : "Nenhum corte esperando revisão."}</p>`}</div>`;
  }
  const job = state.data.items.find((j) => j.id === pv.view);
  return job ? `${screenHead(liveName(job))}<div class="scr-body">${jobCard(job)}</div>` : "";
}
const screenHead = (title) => `<div class="scr-head"><button type="button" class="ghost icon-only" data-scr="back" aria-label="Voltar">${icon("left")}</button><h2>${esc(title)}</h2></div>`;

function phoneClipHtml() {
  const [job, clip] = findClip(state.data, ...pv.clip);
  if (!job || !clip) return "";
  const c = view(job, clip), key = clipKey(job.id, clip.id);
  const busy = ["approved", "rendering"].includes(c.status), ready = showReady(job, c);
  const [label, cls, ic] = clipStatus(c);
  const list = reviewList(), at = list.findIndex(([j, k]) => j === job.id && k === clip.id);
  const go = (d, l, i) => `<button type="button" class="ghost icon-only" data-scr="${d < 0 ? "prev" : "next"}" aria-label="${l}" ${list[at + d] && at >= 0 ? "" : "disabled"}>${icon(i)}</button>`;
  const head = `<div class="scr-head"><button type="button" class="ghost icon-only" data-scr="back" aria-label="Voltar para os cortes">${icon("x")}</button>
        <h2>${esc(clipName(c))}${at >= 0 ? `<small>${at + 1} de ${list.length}</small>` : ""}</h2>${go(-1, "Corte anterior", "left")}${go(1, "Próximo corte", "right")}
        ${ready ? `<button type="button" class="ghost small" data-act="edit-on">Editar</button>` : ""}<button type="button" class="ghost icon-only" data-scr="more" aria-label="Mais opções">${icon("dots")}</button></div>`;
  const wrap = (html) => `<article class="clip${ready ? " is-ready" : ""}" id="clip-${esc(key)}" data-job="${esc(job.id)}" data-clip="${esc(clip.id)}">${head}${html}</article>`;
  if (ready) return wrap(`<div class="scr-body">${readyHtml(job, clip, c)}</div>${readyActs(job, c)}`);
  return wrap(`<div class="cl-pv">${previewBox(job, c)}
        <div class="cl-info">${badgeHtml(label, cls, ic)}
          <p class="cl-dur"><b>${Math.round(c.end - c.start)} s</b>${c.score != null ? ` · nota ${c.score}` : ""}</p>
          ${[...(c.reasons || []).slice(0, 3), scoreWhy(c)].filter(Boolean).map((x) => `<p class="muted small">${esc(x)}</p>`).join("")}
          ${c.step ? `<p class="muted small">${esc(c.step)}</p>` : ""}</div></div>
      ${clipTabsHtml()}
      <div class="scr-body" role="tabpanel">${c.status === "error" ? errorHtml(c.error, c.run_url) : ""}${clipTabHtml(job, c, busy)}${pv.tab === "legenda" ? safeHtml(job, c) : ""}</div>
      ${clipActs(job, clip, c)}`);
}

function paintScreen(el, html) {
  const top = el.querySelector(".scr-body")?.scrollTop || 0;
  el.classList.toggle("hidden", !html);
  el.innerHTML = html;
  const body = el.querySelector(".scr-body");
  if (body) body.scrollTop = top;
}

/** Tudo o que a página mostra no celular (no lugar dos cards abertos do computador). */
function renderPhone() {
  const items = [...state.data.items].reverse();
  if (pv.view && !MIXED.includes(pv.view) && !items.some((j) => j.id === pv.view)) closeView();
  if (pv.clip && !findClip(state.data, ...pv.clip)[1]) closeClip();
  const top = topClips();
  $("#top10").classList.toggle("hidden", !top.length);
  $("#top10").innerHTML = top.length ? `<button type="button" class="top-card" data-view="top">
      <span class="top-ims" aria-hidden="true">${top.slice(0, 3).map(([j, c]) => `<img src="${esc(stillUrl(c) || thumbOf(j))}" alt="">`).join("")}</span>
      <span class="ms-l"><b>Top 10 cortes</b><small>Notas de ${top.at(-1)[1].score} a ${top[0][1].score}, de todos os vídeos</small></span>${icon("right")}</button>` : "";
  $("#jobs").setAttribute("aria-busy", "false");
  $("#jobs").innerHTML = (items.length ? rowsHtml(items, phoneJobRow) : `<p class="muted m-none">Nenhum vídeo analisado ainda. Cole um link acima.</p>`);
  paintScreen($("#scr-view"), pv.view ? phoneViewHtml() : "");
  paintScreen($("#scr-clip"), pv.clip ? phoneClipHtml() : "");
  document.documentElement.classList.toggle("m-lock", !!(pv.view || pv.clip));
  if (!state.jumped && location.hash.startsWith("#job-")) {
    const id = decodeURIComponent(location.hash.slice(5));
    if (items.some((j) => j.id === id)) { state.jumped = true; history.replaceState(history.state, "", location.pathname); openView(id); }
  }
}

function openView(id) {
  pv.view = id;
  pv.offView ||= M.layer(() => { pv.offView = null; closeView(); });
  render();
  $("#scr-view .scr-body").scrollTop = 0;
}
function closeView() { pv.offView?.(); pv.offView = null; if (pv.view) { pv.view = null; render(); } }

function openClip(jobId, clipId) {
  const [, clip] = findClip(state.data, jobId, clipId);
  if (!clip) return;
  pv.clip = [jobId, clipId];
  pv.tab = "trecho";
  delete state.editing[clipKey(jobId, clipId)];
  state.playing = null;
  pv.offClip ||= M.layer(() => { pv.offClip = null; closeClip(); });
  render();
}
function closeClip() {
  pv.offClip?.(); pv.offClip = null;
  if (!pv.clip) return;
  const [jobId, clipId] = pv.clip, key = clipKey(jobId, clipId);
  pv.clip = null;
  state.playing = null;
  render();
  if (state.edits[key]) toast("As mudanças ficaram guardadas neste aparelho.", { action: { label: "Salvar", fn: () => saveClip(jobId, clipId, {}, `shorts: editar ${jobId}/${clipId}`, "Mudanças salvas.") } });
}

/** Depois de aprovar ou descartar: abre o próximo corte que falta revisar na mesma lista, ou volta para ela. */
function nextClip(list, at) {
  if (pv.view === "approved") { // aqui nada sai por ter sido visto: segue só para a frente, sem voltar ao começo
    const n = list.slice(at + 1).find(([j, c]) => findClip(state.data, j, c)[1]?.status === "done");
    if (n) openClip(...n); else closeClip();
    return;
  }
  const rest = [...list.slice(at + 1), ...list.slice(0, at)];
  const n = rest.find(([j, c]) => { const x = findClip(state.data, j, c)[1]; return x && (pv.view === "saved" ? isSaved(x) : isWaiting(x)); });
  if (n) openClip(...n); else closeClip();
}
function reviewList() {
  if (MIXED.includes(pv.view)) return mixedClips(pv.view).map(([j, c]) => [j.id, c.id]);
  const job = state.data.items.find((j) => j.id === pv.clip?.[0]);
  return sortClips((job?.clips || []).filter((c) => c.status !== "rejected" || state.rejIn === job.id || c.id === pv.clip[1])).map((c) => [job.id, c.id]);
}

function clipMenu() {
  const [jobId, clipId] = pv.clip;
  const [job, clip] = findClip(state.data, jobId, clipId);
  const c = clip.status;
  M.sheet({ title: clipName(clip), sub: `${fmtT(clip.start)} a ${fmtT(clip.end)}`, items: [
    c === "done" && { v: "reject", label: "Descartar", sub: "Vai para a aba Descartados; dá para restaurar", icon: "trash", cls: "danger" },
    c === "done" && { v: "approve", label: "Gerar de novo", icon: "refresh" },
    { v: "caption", label: "Copiar o texto do post", icon: "copy" },
    { label: isTwitch(job) ? "Abrir na Twitch" : "Abrir no YouTube", icon: "external", href: job.url, blank: true },
  ], pick: (v) => {
    const b = document.createElement("button"); // mesma ação dos botões da página
    b.dataset.act = v;
    $("#scr-clip .clip").appendChild(b);
    phoneAction(b);
    b.remove();
  } });
}
async function phoneAction(btn) {
  const act = btn.dataset.act, cur = pv.clip;
  if (!cur || !["approve", "reject", "keep"].includes(act)) { onAction(btn); return; }
  const list = reviewList(), at = list.findIndex(([j, c]) => j === cur[0] && c === cur[1]);
  const kept = isSaved(findClip(state.data, ...cur)[1] || {});
  await onAction(btn);
  const now = findClip(state.data, ...cur)[1];
  const ok = act === "keep" ? !kept && now && isSaved(now) : now?.status === (act === "approve" ? "approved" : "rejected");
  if (ok && pv.clip === cur) nextClip(list, Math.max(0, at)); // não gravou: continua no mesmo corte
}

/** Cliques do celular; devolve true quando já cuidou. */
function phoneClick(ev) {
  if (!M.on()) return false;
  const q = (s) => ev.target.closest(s);
  let b;
  if ((b = q("[data-scr]"))) { const step = { prev: -1, next: 1 }[b.dataset.scr];
    if (step) { const l = reviewList(), i = l.findIndex(([j, c]) => j === pv.clip[0] && c === pv.clip[1]); if (l[i + step]) { const tab = pv.tab; openClip(...l[i + step]); pv.tab = tab; render(); } }
    else if (b.dataset.scr === "more") clipMenu(); else if (pv.clip) closeClip(); else closeView(); return true; }
  if ((b = q("[data-cltab]"))) { pv.tab = b.dataset.cltab; render(); $("#scr-clip .scr-body").scrollTop = 0; return true; }
  if ((b = q("[data-view]"))) { openView(b.dataset.view); return true; }
  if ((b = q("[data-open]"))) { openClip(b.closest("[data-job]").dataset.job, b.dataset.open); return true; }
  if (pv.clip && (b = q("button[data-act]"))) { phoneAction(b); return true; }
  return false;
}
document.addEventListener("vitrine:tela", () => { if (state.data.items.length) render(); });
