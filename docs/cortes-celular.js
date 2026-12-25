"use strict";
// Cortes no celular: lista dos vídeos analisados, os cortes de um vídeo por vez e a edição em tela cheia,
// com a prévia fixa e as abas Trecho, Câmera, Legenda e Formato.
// Usa as funções e o estado de shorts.js (carregado depois) e as camadas de mobile.js.

const pv = { view: null, clip: null, tab: "trecho", offView: null, offClip: null, tw: false }; // view: "top", "saved", "approved" ou id do vídeo
const CLIP_TABS = [["trecho", "Trecho"], ["camera", "Câmera"], ["legenda", "Legenda"], ["formato", "Formato"]];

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
      <span class="ms-l"><b class="clamp">${esc(job.yt?.title || job.url)}</b><small class="jr-m">${bits.join("")}</small></span>${icon("right")}</button>`;
}

/** Grade de cortes de um vídeo (ou o Top 10), sem editor dentro. */
function phoneViewHtml() {
  if (MIXED.includes(pv.view)) {
    const saved = pv.view === "saved", approved = pv.view === "approved", top = mixedClips(pv.view);
    return `${screenHead(mixedTitle(pv.view))}<div class="scr-body">${approved ? (top.length ? approvedIntro() : "") : saved ? (top.length ? savedIntro() : "") : `<p class="muted small">As notas mais altas entre os cortes que faltam revisar.</p>${TV.button("top", "Tocar o Top 10")}`}
      ${pickTools(top)}${top.length ? `<div class="clip-grid">${top.map(([job, clip]) => `<div class="top-item" data-job="${esc(job.id)}">${clipTile(job, clip, false)}${clipSource(job, saved)}</div>`).join("")}</div>`
        : `<p class="muted">${approved ? "Nenhum corte aprovado." : saved ? "Nenhum corte salvo." : "Nenhum corte esperando revisão."}</p>`}</div>`;
  }
  const job = state.data.items.find((j) => j.id === pv.view);
  return job ? `${screenHead(job.yt?.title || "Cortes")}<div class="scr-body">${jobCard(job)}</div>` : "";
}
const screenHead = (title) => `<div class="scr-head"><button type="button" class="ghost icon-only" data-scr="back" aria-label="Voltar">${icon("left")}</button><h2>${esc(title)}</h2></div>`;

function phoneClipHtml() {
  const [job, clip] = findClip(state.data, ...pv.clip);
  if (!job || !clip) return "";
  const c = view(job, clip), key = clipKey(job.id, clip.id);
  const busy = ["approved", "rendering"].includes(c.status);
  const dirty = !!state.edits[key] || (c.layout === "cam" && !!state.camEdits[job.id]);
  const [label, cls, ic] = clipStatus(c);
  const files = clipFiles(c), main = files.find(([f]) => f === "9:16") || files[0];
  const video = c.status === "done" && main && state.playing !== key;
  const dis = busy ? "disabled" : "";
  let action = "";
  if (["suggested", "error"].includes(c.status)) action = `<button type="button" class="primary small" data-act="approve">Aprovar</button>`;
  else if (c.status === "done" && clipStale(job, clip, c)) action = `<button type="button" class="primary small" data-act="approve">Gerar de novo</button>`;
  else if (c.status === "approved") action = `<button type="button" class="ghost small" data-act="unapprove">Cancelar</button>`;
  else if (c.status === "rejected") action = `<button type="button" class="ghost small" data-act="restore">Restaurar</button>`;
  const tabs = {
    trecho: () => `${rulerHtml(job, c, busy)}
        <div class="grid2e"><label>Início <input data-f="start" inputmode="numeric" value="${fmtT(c.start)}" ${dis}></label><label>Fim <input data-f="end" inputmode="numeric" value="${fmtT(c.end)}" ${dis}></label></div>
        <label>Título (para você se organizar)<input data-f="title" value="${esc(c.title)}" ${dis}></label>
        ${c.text ? `<p class="quote small">“${esc(c.text)}”</p>` : ""}`,
    camera: () => `<label>Enquadramento<select data-f="layout" ${dis}>
          <option value="cam" ${c.layout === "cam" ? "selected" : ""}>Tela cheia + câmera em cima</option>
          <option value="crop" ${c.layout === "crop" ? "selected" : ""}>Tela cheia (corta as laterais)</option>
          <option value="blur" ${!["crop", "cam"].includes(c.layout) ? "selected" : ""}>Vídeo inteiro + fundo desfocado</option></select></label>
        ${c.layout === "cam" ? camEditor(job, busy) : ""}${frameHtml(job, c, busy)}`,
    legenda: () => `${subsHtml(c, busy)}${video ? "" : safeHtml(job, c)}`,
    formato: () => `${postHtml(job, c)}${formatsHtml(c, busy)}`,
  };
  return `<article class="clip" id="clip-${esc(key)}" data-job="${esc(job.id)}" data-clip="${esc(clip.id)}">
      <div class="scr-head"><button type="button" class="ghost icon-only" data-scr="back" aria-label="Voltar para os cortes">${icon("left")}</button>
        <h2>${fmtT(c.start)} – ${fmtT(c.end)}</h2><button type="button" class="ghost icon-only" data-scr="more" aria-label="Mais opções">${icon("dots")}</button>${action}</div>
      <div class="cl-pv">${video ? `<video src="${esc(main[1].url)}" controls preload="metadata" playsinline style="aspect-ratio:${main[0].replace(":", "/")}"></video>` : previewBox(job, c)}
        <div class="cl-info">${badgeHtml(label, cls, ic)}
          <p class="cl-dur"><b>${Math.round(c.end - c.start)} s</b>${c.score != null ? ` · nota ${c.score}` : ""}</p>
          ${(c.reasons || []).slice(0, 3).map((x) => `<p class="muted small">${esc(x)}</p>`).join("")}
          ${c.step ? `<p class="muted small">${esc(c.step)}</p>` : ""}</div></div>
      <div class="cl-tabs" role="tablist" aria-label="Partes do corte">${CLIP_TABS.map(([k, l]) => `<button type="button" role="tab" data-cltab="${k}" aria-selected="${pv.tab === k}">${l}</button>`).join("")}</div>
      <div class="scr-body" role="tabpanel">${c.status === "error" ? errorHtml(c.error, c.run_url) : ""}${tabs[pv.tab]()}</div>
      ${dirty && !busy ? `<div class="cl-foot"><button type="button" class="ghost" data-act="discard-edits">Desfazer</button><button type="button" class="ghost" data-act="save">Salvar sem aprovar</button></div>` : ""}
    </article>`;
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
      <span class="top-ims" aria-hidden="true">${top.slice(0, 3).map(([j]) => `<img src="${esc(thumbOf(j))}" alt="">`).join("")}</span>
      <span class="ms-l"><b>Top 10 cortes</b><small>Notas de ${top.at(-1)[1].score} a ${top[0][1].score}, de todos os vídeos</small></span>${icon("right")}</button>` : "";
  $("#jobs").setAttribute("aria-busy", "false");
  const kept = savedClips().length;
  const okd = approvedSummary();
  $("#jobs").innerHTML = (okd ? `<button type="button" class="job-row" data-view="approved"><span class="ms-l"><b>Cortes aprovados</b><small class="jr-m"><b class="jr-n">${okd}</b></small></span>${icon("right")}</button>` : "") + (kept ? `<button type="button" class="job-row" data-view="saved"><span class="ms-l"><b>Cortes salvos</b><small class="jr-m"><b class="jr-n">${kept} para editar e gerar</b></small></span>${icon("right")}</button>` : "") + (items.length ? items.map(phoneJobRow).join("") : `<p class="muted m-none">Nenhum vídeo analisado ainda. Cole um link acima.</p>`);
  $("#show-rejected").closest("label").classList.toggle("hidden", !pv.view);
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
  pv.tab = clip.status === "done" ? "formato" : "trecho";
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
  if (state.edits[key]) toast("Você mudou este corte e não salvou.", { action: { label: "Salvar", fn: () => saveClip(jobId, clipId, {}, `shorts: editar ${jobId}/${clipId}`).then(() => toast("Salvo.")) } });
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
  return sortClips(job?.clips || []).map((c) => [job.id, c.id]);
}

function clipMenu() {
  const [jobId, clipId] = pv.clip;
  const [job, clip] = findClip(state.data, jobId, clipId);
  const c = clip.status;
  M.sheet({ title: `Corte ${fmtT(clip.start)} – ${fmtT(clip.end)}`, items: [
    ["suggested", "error", "done"].includes(c) && { v: "reject", label: "Descartar", sub: "Some da lista; dá para restaurar", icon: "trash", cls: "danger" },
    c === "suggested" && { v: "keep", label: isSaved(clip) ? "Tirar dos salvos" : "Salvar para depois", icon: "check" },
    c === "done" && { v: "approve", label: "Gerar de novo", icon: "refresh" },
    { v: "caption", label: "Copiar a legenda do post", icon: "copy" },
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
  if (!cur || !["approve", "reject"].includes(act)) { onAction(btn); return; }
  const list = reviewList(), at = list.findIndex(([j, c]) => j === cur[0] && c === cur[1]);
  const was = findClip(state.data, ...cur)[1]?.status;
  await onAction(btn);
  const st = findClip(state.data, ...cur)[1]?.status;
  if (st !== (act === "approve" ? "approved" : "rejected")) return; // não gravou: continua no mesmo corte
  if (act === "reject") toast("Corte descartado.", { action: { label: "Desfazer", fn: () => saveClip(cur[0], cur[1], { status: was }, `shorts: restaurar ${cur.join("/")}`) } });
  if (pv.clip === cur) nextClip(list, Math.max(0, at));
}

/** Cliques do celular; devolve true quando já cuidou. */
function phoneClick(ev) {
  if (!M.on()) return false;
  const q = (s) => ev.target.closest(s);
  let b;
  if ((b = q("[data-scr]"))) { if (b.dataset.scr === "more") clipMenu(); else if (pv.clip) closeClip(); else closeView(); return true; }
  if ((b = q("[data-cltab]"))) { pv.tab = b.dataset.cltab; render(); $("#scr-clip .scr-body").scrollTop = 0; return true; }
  if ((b = q("[data-view]"))) { openView(b.dataset.view); return true; }
  if ((b = q("[data-jump]"))) { openClip(b.closest("[data-job]").dataset.job, b.dataset.jump); return true; }
  if ((b = q("[data-open]"))) { openClip(b.closest("[data-job]").dataset.job, b.dataset.open); return true; }
  if (q("#tw-sum")) { pv.tw = !pv.tw; $("#twitch").classList.toggle("m-open", pv.tw); return true; }
  if (pv.clip && (b = q("button[data-act]"))) { phoneAction(b); return true; }
  return false;
}
document.addEventListener("vitrine:tela", () => { if (state.data.items.length) render(); });
