"use strict";
// Lista da Fila: uma busca para tudo (espera, enviados, novidades, sugestões e Shorts), a coluna da direita em abas com
// uma linha por vídeo, as visualizações da Bilibili nos enviados e a volta para onde você estava.
// Usa as funções e o estado de app.js, recent.js, suggest.js e ytshorts.js.

// ------------------------------------------------------------------ voltar para onde estava
// Busca, filtro, linhas abertas e rolagem ficam guardados nesta aba do navegador: valem ao voltar de outra página e ao recarregar.
const PLACE_KEY = "vitrine.lista";
const PLACE_MAX = 60 * 60 * 1000;
const place = { y: 0, moved: false };

function savePlace() {
  try {
    sessionStorage.setItem(PLACE_KEY, JSON.stringify({ at: Date.now(), y: Math.round(scrollY), q: state.q || "", filter: state.filter,
      shown: state.shown || 0, openRow: state.openRow || null, dgame: state.dgame, dsit: state.dsit, side: state.side,
      sideY: $("#side-body")?.scrollTop || 0 }));
  } catch (_) { /* bloqueado */ }
}

function restorePlace() {
  let p = null;
  try { p = JSON.parse(sessionStorage.getItem(PLACE_KEY) || "null"); } catch (_) { /* estragado */ }
  if (!p || Date.now() - p.at > PLACE_MAX) return;
  Object.assign(state, { q: p.q || "", filter: FILTERS[p.filter] ? p.filter : state.filter, shown: p.shown || PAGE_SIZE, shownFor: p.filter,
    openRow: p.openRow, dgame: p.dgame || "", dsit: p.dsit || "", side: p.side || state.side, filterChecked: true });
  $("#queue-q").value = state.q;
  if (location.hash) return; // o link pede um lugar certo da página
  place.y = p.y || 0;
  place.sideY = p.sideY || 0;
}

/** Rola até onde estava. Repete depois da atualização, se você ainda não mexeu na página. */
function goToPlace() {
  if (place.moved) return;
  const side = $("#side-body");
  if (side && place.sideY) side.scrollTop = place.sideY;
  if (place.y && Math.abs(scrollY - place.y) > 2) scrollTo({ top: place.y, behavior: "instant" });
}

// ------------------------------------------------------------------ visualizações na Bilibili
const VIEWS_PATH = "stats/stats.json";
const VIEWS_EVERY = 30 * 60 * 1000;
const views = { map: {}, at: null, loadedAt: 0 };

async function loadViews() {
  if (Date.now() - views.loadedAt < VIEWS_EVERY) return;
  views.loadedAt = Date.now();
  try {
    const f = await gh(`/contents/${VIEWS_PATH}?ref=${BRANCH}`);
    const d = JSON.parse(b64decodeUtf8(f.content));
    views.at = d.updated_at || null;
    views.map = {};
    for (const v of Object.values(d.videos || {})) if (v.bvid && v.now?.bilibili?.views != null) views.map[v.bvid] = v.now.bilibili.views;
  } catch (_) { /* ainda sem números: a coluna fica vazia */ }
}

function viewsHtml(i) {
  const n = views.map[i.bvid];
  if (n == null) return "";
  return `<span class="bviews" title="${esc(`${n.toLocaleString("pt-BR")} visualizações na Bilibili${views.at ? `, conferidas ${fmtAgo(views.at)}` : ""}`)}">${icon("play")}${fmtCount(n)}<span class="sr-only"> visualizações na Bilibili</span></span>`;
}

// ------------------------------------------------------------------ enviados: filtros por jogo e situação
const itemGame = (i) => sugGame({ title: `${i.title || ""} ${i.yt?.title || ""}` });
const itemSit = (i) => (REVIEW_KIND[i.review?.kind] ? i.review.kind : "sent");
const SIT_LABEL = { live: "No ar", review: "Em análise", scheduled: "Agendado", rejected: "Recusado", blocked: "Bloqueado", failed: "Falhou na Bilibili",
  removed: "Removido", unknown: "Não encontrado", sent: "Enviado, sem conferir" };

/** Filtros da aba Enviados (uma linha com dois menus) e a lista já filtrada. */
function doneFilter(items) {
  const box = $("#done-tools");
  const show = state.filter === "done" && !state.q && items.length > 3;
  box.classList.toggle("hidden", !show);
  if (state.filter !== "done" || state.q) return items;
  const count = (list, f) => list.reduce((m, i) => { const k = f(i); m[k] = (m[k] || 0) + 1; return m; }, {});
  const games = count(items, itemGame), sits = count(items, itemSit);
  if (state.dgame && !games[state.dgame]) state.dgame = "";
  if (state.dsit && !sits[state.dsit]) state.dsit = "";
  const out = items.filter((i) => (!state.dgame || itemGame(i) === state.dgame) && (!state.dsit || itemSit(i) === state.dsit));
  const label = Object.fromEntries(SUG_GAMES.map(([g, l]) => [g, l]));
  const opts = (map, cur, all, name) => `<option value="">${all}</option>` + Object.entries(map).sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `<option value="${esc(k)}"${k === cur ? " selected" : ""}>${esc(name(k))} (${n})</option>`).join("");
  const html = `<select class="mini-sel" data-df="dgame" aria-label="Filtrar enviados pelo jogo">${opts(games, state.dgame, "Todos os jogos", (g) => label[g] || (g === "Outros" ? "Outros jogos" : g))}</select>
    <select class="mini-sel" data-df="dsit" aria-label="Filtrar enviados pela situação">${opts(sits, state.dsit, "Qualquer situação", (s) => SIT_LABEL[s])}</select>
    ${out.length < items.length ? `<span class="muted small">${out.length} de ${items.length}</span><button type="button" class="link-btn small" data-df-clear>Limpar</button>` : ""}`;
  if (box.dataset.html !== html && !box.contains(document.activeElement)) { box.innerHTML = html; box.dataset.html = html; }
  else if (box.dataset.html !== html) { const f = document.activeElement.dataset.df; box.innerHTML = html; box.dataset.html = html; box.querySelector(`[data-df="${f}"]`)?.focus(); }
  return out;
}

/** Enviados: o que foi recusado vem primeiro, depois os meses. */
function doneListHtml(items, rows) {
  const bad = items.filter(hasProblem), ids = new Set(bad.map((i) => i.id));
  return (bad.length ? `<h4 class="grp m-month grp-bad">Com problema <b>${bad.length}</b></h4>${bad.map(rows).join("")}` : "")
    + phoneDoneHtml(items.filter((i) => !ids.has(i.id)), rows);
}

// ------------------------------------------------------------------ uma linha por vídeo (Novos, Sugestões e Shorts)
const SIDE = {
  recent: { name: "Novos", free: (v) => isRegular(v) && recentState(v).free, all: () => recent.data?.videos || [], add: (l, open) => waitVideos(l, { open }) },
  suggest: { name: "Sugestões", free: (v) => sugFree(v), all: () => sug.data?.videos || [], add: (l, open) => waitVideos(l, { open }), hide: (l) => sugHide(l) },
  ytshorts: { name: "Shorts", free: (v) => ytsFree(v), all: () => yts.data?.videos || [], add: (l, open) => ytsWait(l, open), hide: (l) => ytsHide(l) },
};

function sideRow(src, v, { pick = true, note = "" } = {}) {
  const id = encodeURIComponent(v.id), short = src === "ytshorts";
  const title = short ? ytsTitle(v.title) || v.title : v.title;
  const yt = short ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}`;
  const nums = [v.views ? `${fmtCount(v.views)} views` : "", v.published ? fmtAgo(v.published) : "", src === "suggest" && v.thumb ? (v.thumb.clean ? "thumb limpa" : "texto na thumb") : "", note]
    .filter(Boolean).join(" · ");
  const why = src === "suggest" && (v.reasons || []).length
    ? `<details class="srow-why"><summary title="Nota de 0 a 100. Toque para ver o motivo">nota ${esc(v.score)}</summary><ul>${v.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul></details>` : "";
  const img = short ? `<img src="https://i.ytimg.com/vi/${esc(id)}/oardefault.jpg" alt="" loading="lazy" onerror="if(!this.dataset.f){this.dataset.f=1;this.src='https://i.ytimg.com/vi/${esc(id)}/hqdefault.jpg'}else{this.parentNode.classList.add('noimg')}">`
    : `<img src="https://i.ytimg.com/vi/${esc(id)}/mqdefault.jpg" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">`;
  return `<article class="srow${short ? " short" : ""}" data-vid="${esc(v.id)}" data-src="${src}" aria-labelledby="sr-${src}-${esc(v.id)}">
      <div class="srow-pic">${pick && SIDE[src].hide ? pickBox(src, v) : ""}<a class="thumb" href="${esc(yt)}" target="_blank" rel="noopener" tabindex="-1" aria-hidden="true">${img}${v.duration ? `<span class="dur">${fmtDur(v.duration)}</span>` : ""}</a></div>
      <div class="srow-txt"><h3 id="sr-${src}-${esc(v.id)}" title="${esc(title)}"><a href="${esc(yt)}" target="_blank" rel="noopener">${esc(title)}</a></h3>
        <div class="srow-meta">${why}<span class="muted small">${esc(nums)}</span></div></div>
      <div class="srow-acts">
        <button type="button" class="primary bili small" data-side="start" title="Revisar e subir para a Bilibili">${icon("up")}Subir</button>
        <button type="button" class="ghost small icon-only" data-side="wait" aria-label="Pôr na lista de espera" title="Pôr na lista de espera">${icon("plus")}</button>
        ${SIDE[src].hide ? `<button type="button" class="ghost small icon-only srow-hide" data-side="hide" aria-label="Tirar da lista" title="Tirar da lista (não volta mais)">${icon("x")}</button>` : ""}
      </div>
    </article>`;
}

function sideAction(btn) {
  const row = btn.closest("[data-src]"), src = SIDE[row.dataset.src];
  const v = src.all().find((x) => x.id === row.dataset.vid);
  if (!v) return;
  if (btn.dataset.side === "hide") src.hide([v]);
  else src.add([v], btn.dataset.side === "start");
}

/** Abas da coluna da direita (no celular cada uma é uma linha que abre). */
function renderSide() {
  const col = $("#side");
  const n = Object.fromEntries(Object.entries(SIDE).map(([k, s]) => [k, s.all().filter(s.free).length]));
  n.suggest = Math.min(SUG_SHOW, n.suggest);
  state.side ||= SIDE[localStorage.getItem("vitrine.side")] ? localStorage.getItem("vitrine.side") : "";
  const cur = state.side || (n.recent || !n.suggest ? "recent" : "suggest");
  col.dataset.side = cur;
  col.classList.toggle("hidden", !state.token || !(state.loadedOnce || state.cached));
  const html = Object.entries(SIDE).map(([k, s]) => `<button type="button" role="tab" id="stab-${k}" aria-controls="${k}" aria-selected="${k === cur}"${k === cur ? "" : ' tabindex="-1"'} data-stab="${k}">${s.name}${n[k] ? ` <b>${n[k]}</b>` : ""}</button>`).join("");
  const tabs = $("#side-tabs");
  if (tabs.dataset.html !== html) {
    const focus = tabs.contains(document.activeElement);
    tabs.innerHTML = html;
    tabs.dataset.html = html;
    if (focus) tabs.querySelector('[aria-selected="true"]').focus();
  }
}

function pickSide(k, focus) {
  if (!SIDE[k]) return;
  state.side = k;
  try { localStorage.setItem("vitrine.side", k); } catch (_) { /* bloqueado */ }
  renderSide();
  $("#side-body").scrollTop = 0;
  if (focus) $(`#stab-${k}`).focus();
}

// ------------------------------------------------------------------ uma busca para tudo
const MORE_STEP = 8;
/** Todas as palavras em qualquer ordem, sem acento; colar um link ou o ID do vídeo também acha. */
function matcher(q) {
  const vid = youtubeId(q);
  const words = norm(q).split(/\s+/).filter(Boolean);
  return (text, id, bv) => (vid ? id === vid : words.every((w) => norm(text).includes(w)) || id === q || (!!bv && bv === q));
}

/** Resultado da busca, separado pelo lugar onde cada vídeo está. */
function searchHtml(rows) {
  const hit = matcher(state.q);
  const inQueue = [...state.queue.items].reverse().filter((i) => hit(`${i.title || ""} ${i.yt?.title || ""} ${i.full_title || ""}`, i.yt?.id || youtubeId(i.url), i.bvid));
  const out = [], seen = new Set(inQueue.map((i) => i.yt?.id || youtubeId(i.url)));
  const head = (name, n, where) => `<h3 class="grp find-grp">${name} <b>${n}</b><span class="muted small">${where}</span></h3>`;
  const live = inQueue.filter(FILTERS.active), waiting = inQueue.filter(FILTERS.waiting), done = inQueue.filter(FILTERS.done);
  if (live.length) out.push(head("Pendentes", live.length, "na fila de envio") + live.map(itemHtml).join(""));
  if (waiting.length) out.push(head("Na espera", waiting.length, "esperando você clicar em Subir") + waiting.map(itemHtml).join(""));
  if (done.length) out.push(head("Enviados", done.length, "já estão na Bilibili") + phoneDoneHtml(done, rows));
  const cut = (key, list, row) => {
    const max = (state.findMore?.[key] || 1) * MORE_STEP;
    return list.slice(0, max).map(row).join("") + (list.length > max ? `<button type="button" class="ghost small m-more" data-find-more="${key}">Mostrar mais ${Math.min(MORE_STEP, list.length - max)} (faltam ${list.length - max})</button>` : "");
  };
  // Conta da Bilibili: enviados por fora da Vitrine
  const known = new Set(state.queue.items.map((i) => i.bvid).filter(Boolean));
  const outside = (bili.raw?.videos || []).filter((v) => !known.has(v.bv) && hit(v.title || "", (v.yt || [])[0], v.bv));
  outside.forEach((v) => (v.yt || []).forEach((id) => seen.add(id)));
  if (outside.length) out.push(head("Na sua conta da Bilibili", outside.length, "enviados por fora da Vitrine") + cut("bili", outside, (v) => `<article class="srow plain"><div class="srow-txt"><h3><a href="https://www.bilibili.com/video/${esc(v.bv)}" target="_blank" rel="noopener">${esc(v.title)}</a></h3></div>
      <div class="srow-acts"><a class="btn ghost small" href="https://www.bilibili.com/video/${esc(v.bv)}" target="_blank" rel="noopener">${icon("external")}Ver</a></div></article>`));
  const where = { recent: ["Novos no canal", "ainda fora da fila"], suggest: ["Sugestões", "ainda fora da fila"], ytshorts: ["Shorts", "ainda fora da fila"] };
  for (const [src, s] of Object.entries(SIDE)) {
    const gone = src === "suggest" ? sugIsHidden : src === "ytshorts" ? ytsIsHidden : () => false;
    const list = s.all().filter((v) => !seen.has(v.id) && !v.sent && !v.live && (s.free(v) || (gone(v.id) && !queuedByVid(v.id))) && hit(v.title || "", v.id));
    list.forEach((v) => seen.add(v.id));
    if (list.length) out.push(head(where[src][0], list.length, where[src][1]) + cut(src, list, (v) => sideRow(src, v, { pick: false, note: gone(v.id) ? "tirado da lista por você" : "" })));
  }
  if (out.length) return out.join("");
  return `<p class="muted m-none">Nenhum vídeo com "${esc(state.q)}" na espera, nos enviados, nas sugestões nem nos Shorts.
    Se ele está no YouTube, cole o link no campo de cima.</p>`;
}

function setFilter(f) {
  if (state.q) { state.q = ""; $("#queue-q").value = ""; } // escolher uma aba sai da busca
  state.filter = f;
  localStorage.setItem("yt2bili.filter", f);
  render();
}

function initList() {
  addEventListener("pagehide", savePlace);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") savePlace(); });
  ["wheel", "touchmove", "keydown", "pointerdown"].forEach((t) => addEventListener(t, () => { place.moved = true; }, { passive: true, once: true }));
  $("#side-tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-stab]"); if (b) pickSide(b.dataset.stab); });
  $("#side-tabs").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const ks = Object.keys(SIDE), i = ks.indexOf($("#side").dataset.side);
    pickSide(ks[(i + (e.key === "ArrowRight" ? 1 : ks.length - 1)) % ks.length], true);
  });
  ["#side", "#queue"].forEach((s) => $(s).addEventListener("click", (e) => {
    const b = e.target.closest("[data-side]");
    if (b && b.closest("[data-src]")) { sideAction(b); return; }
    const m = e.target.closest("[data-find-more]");
    if (m) { state.findMore = { ...state.findMore, [m.dataset.findMore]: (state.findMore?.[m.dataset.findMore] || 1) + 2 }; render(); }
  }));
  $("#done-tools").addEventListener("change", (e) => { const k = e.target.dataset.df; if (k) { state[k] = e.target.value; state.shown = PAGE_SIZE; render(); } });
  $("#done-tools").addEventListener("click", (e) => { if (e.target.closest("[data-df-clear]")) { state.dgame = state.dsit = ""; render(); } });
  // "/" leva à busca; Esc limpa
  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && !e.target.closest("input, textarea, select, dialog") && !e.ctrlKey && !e.metaKey) { e.preventDefault(); $("#queue-q").focus(); }
  });
  $("#queue-q").addEventListener("keydown", (e) => { if (e.key === "Escape" && e.target.value) { e.target.value = ""; e.target.dispatchEvent(new Event("input")); } });
  const hash = () => { if (location.hash === "#ytshorts") { pickSide("ytshorts"); $("#side").scrollIntoView({ block: "start" }); } };
  hash();
  addEventListener("hashchange", hash);
}
