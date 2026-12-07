"use strict";
// Catálogo antigo: cole o link de uma playlist ou do canal, escolha os vídeos e a Vitrine
// agenda um por vez num ritmo fixo (ex.: um por dia às 20h).
// O pedido fica em queue/catalog.json; o workflow "Processar fila" lista os vídeos (yt-dlp, sem baixar).
// Usa as funções e o estado de app.js (carregado depois deste arquivo).

const CATALOG_PATH = "queue/catalog.json";
const catalog = { requests: [], sha: null, sig: "", sel: {}, form: {} };
const TAB_NAMES = { videos: "Vídeos", streams: "Lives", playlist: "Playlist" };
const SHORT_SEC = 180;

/** Link de playlist ou de canal (sem um vídeo específico)? */
function catalogUrl(line) {
  try {
    const u = new URL(line.trim());
    if (!/(^|\.)youtube\.com$/.test(u.hostname) || youtubeId(line)) return false;
    return u.searchParams.has("list") || /^\/(playlist|@[^/]+|channel\/|c\/|user\/)/.test(u.pathname);
  } catch (_) {
    return false;
  }
}

async function loadCatalog() {
  try {
    const f = await gh(`/contents/${CATALOG_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    catalog.requests = JSON.parse(b64decodeUtf8(f.content)).requests || [];
    catalog.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    catalog.requests = [];
    catalog.sha = null;
  }
}

/** Lê a versão mais nova do catálogo, aplica `fn` e grava. Repete em caso de conflito. */
async function mutateCatalog(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await loadCatalog();
    fn(catalog.requests);
    try {
      const body = { message, branch: BRANCH, content: b64encodeUtf8(JSON.stringify({ requests: catalog.requests }, null, 2) + "\n") };
      if (catalog.sha) body.sha = catalog.sha;
      const res = await gh(`/contents/${CATALOG_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      catalog.sha = res.content.sha;
      renderCatalog(true);
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar o catálogo. Tente de novo.");
}

async function addCatalogUrls(urls) {
  await mutateCatalog((list) => {
    for (const url of urls) {
      if (list.some((r) => r.url === url && r.status !== "error")) continue;
      list.push({ id: newId(), url, status: "new", created_at: new Date().toISOString() });
    }
  }, `catálogo: listar ${urls.length} link(s)`);
}

// ------------------------------------------------------------------ seleção e agenda
function inQueueIds() {
  return new Set(state.queue.items.map((i) => i.yt?.id || youtubeId(i.url)).filter(Boolean));
}

/** Vídeos que não podem entrar: já na fila/lista de espera/enviados, ou achados na conta da Bilibili pelo worker. */
function takenIds(r) {
  const q = inQueueIds();
  for (const g of r.groups || []) for (const e of g.entries) if (e.bili) q.add(e.id);
  return q;
}

/** Motivo de um vídeo da playlist estar bloqueado. */
function takenWhy(e) {
  const it = state.queue.items.find((i) => (i.yt?.id || youtubeId(i.url)) === e.id);
  if (it?.status === "done") return "já enviado para a Bilibili";
  if (it?.status === "waiting") return "já está na lista de espera";
  if (it) return "já está na fila";
  return e.bili ? `já está na Bilibili (${e.bili})` : "";
}

function formOf(r) {
  if (!catalog.form[r.id]) {
    const d = new Date(Date.now() + DAY);
    const pad = (n) => String(n).padStart(2, "0");
    catalog.form[r.id] = {
      order: "old", hideShort: true, start: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      time: "20:00", every: "1", mode: "ready", profile: "",
    };
  }
  return catalog.form[r.id];
}

/** Vídeos na ordem mostrada (e usada para agendar): grupo por grupo. */
function orderedEntries(r) {
  const f = formOf(r);
  return (r.groups || []).map((g) => {
    let list = g.entries.slice();
    if (f.order === "old") list.reverse(); // o YouTube lista do mais novo para o mais antigo
    if (f.hideShort) list = list.filter((e) => !e.d || e.d >= SHORT_SEC);
    return { tab: g.tab, list };
  });
}

function selOf(r) {
  if (!catalog.sel[r.id]) {
    const q = takenIds(r);
    catalog.sel[r.id] = new Set((r.groups || []).flatMap((g) => g.entries)
      .filter((e) => !q.has(e.id) && (!e.d || e.d >= SHORT_SEC)).map((e) => e.id));
  }
  return catalog.sel[r.id];
}

/** Horários de publicação: a partir do início, a cada N dias, pulando horários já ocupados na fila. */
function catalogSlots(r, count) {
  const f = formOf(r);
  const [y, m, d] = f.start.split("-").map(Number);
  const [hh, mm] = (f.time || "20:00").split(":").map(Number);
  const busy = state.queue.items.filter((i) => i.publish_at && i.status !== "done").map((i) => new Date(i.publish_at).getTime());
  const step = Number(f.every) || 1;
  const out = [];
  let t = new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0);
  const minStart = Date.now() + 3 * 3600000; // a Bilibili pede pelo menos 2 h de antecedência
  let guard = 0;
  while (out.length < count && guard++ < 5000) {
    const ms = t.getTime();
    if (ms >= minStart && !busy.some((b) => Math.abs(b - ms) < 2 * 3600000)) out.push(new Date(ms));
    t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + step, hh || 0, mm || 0);
  }
  return out;
}

function chosenIds(r) {
  const sel = selOf(r);
  const q = takenIds(r);
  return orderedEntries(r).flatMap((g) => g.list).filter((e) => sel.has(e.id) && !q.has(e.id)).map((e) => e.id);
}

function fmtSlot(d) {
  return d.toLocaleString("pt-BR", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }).replace(".", "");
}

// ------------------------------------------------------------------ tela
function catalogSummary(r) {
  const ids = chosenIds(r);
  if (!ids.length) return "Nenhum vídeo marcado.";
  const slots = catalogSlots(r, ids.length);
  if (!slots.length) return "Escolha uma data de início válida.";
  const first = slots[0], last = slots[slots.length - 1];
  return ids.length === 1 ? `1 vídeo, publicado ${fmtSlot(first)}.`
    : `${ids.length} vídeos, de ${fmtSlot(first)} até ${fmtSlot(last)}.`;
}

function catalogCard(r) {
  const head = (title, sub) => `<div class="row space cat-head">
      <div><h3>${icon("list")}${esc(title)}</h3><p class="muted small">${sub}</p></div>
      <button type="button" class="ghost icon-only" data-cat-act="remove" aria-label="Descartar esta lista">${icon("x")}</button>
    </div>`;
  const link = `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.url.replace(/^https?:\/\/(www\.)?/, ""))}</a>`;
  if (r.status === "new") {
    return `<article class="cat" data-cat="${esc(r.id)}">${head("Listando os vídeos…", `${link} · leva 1 a 2 minutos depois que a execução começa`)}
      <div class="progress"><div class="progress-track"><div class="progress-fill indeterminate"></div></div></div></article>`;
  }
  if (r.status === "error") {
    return `<article class="cat" data-cat="${esc(r.id)}">${head("Não consegui listar os vídeos", link)}
      ${errorHtml(r.error, r.run_url)}
      <div class="row end" style="margin-top:10px"><button type="button" class="primary small" data-cat-act="relist">${icon("refresh")}Listar de novo</button></div></article>`;
  }
  const f = formOf(r);
  const sel = selOf(r);
  const q = takenIds(r);
  const all = (r.groups || []).flatMap((g) => g.entries);
  const queued = all.filter((e) => q.has(e.id)).length;
  const groups = orderedEntries(r);
  const rows = groups.map((g) => `
      ${groups.length > 1 ? `<p class="grp">${esc(TAB_NAMES[g.tab] || g.tab)} <b>${g.list.length}</b></p>` : ""}
      ${g.list.map((e) => {
        const dup = q.has(e.id);
        return `<label class="cat-row${dup ? " dup" : ""}">
          <input type="checkbox" data-cat-pick="${esc(e.id)}" ${sel.has(e.id) && !dup ? "checked" : ""} ${dup ? "disabled" : ""}>
          <span class="thumb"><img src="https://i.ytimg.com/vi/${esc(e.id)}/mqdefault.jpg" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')"></span>
          <span class="cat-t"><span class="clamp">${esc(e.t || e.id)}</span><span class="muted small">${dup ? esc(takenWhy(e)) : esc(fmtDuration(e.d))}</span></span>
        </label>`;
      }).join("")}`).join("");
  const n = chosenIds(r).length;
  const profOpts = (profiles.list || []).map((p) => `<option value="${esc(p.name)}" ${f.profile === p.name ? "selected" : ""}>${esc(p.name)}</option>`).join("");
  return `<article class="cat" data-cat="${esc(r.id)}">
    ${head(r.title || "Playlist", `${all.length} vídeos${queued ? ` · ${queued} já enviados, na fila ou na espera (ficam de fora)` : ""} · ${link}`)}
    ${r.bili_error ? `<p class="muted small">Não consegui conferir a conta da Bilibili desta vez; só os vídeos já registrados na Vitrine ficam de fora.</p>` : ""}
    <div class="row wrap cat-tools">
      <select data-cat-f="order" aria-label="Ordem">
        <option value="old" ${f.order === "old" ? "selected" : ""}>Mais antigos primeiro</option>
        <option value="new" ${f.order === "new" ? "selected" : ""}>Mais novos primeiro</option>
      </select>
      <label class="inline"><input type="checkbox" data-cat-f="hideShort" ${f.hideShort ? "checked" : ""}>Esconder vídeos com menos de 3 min</label>
      <button type="button" class="ghost small" data-cat-act="all">Marcar todos</button>
      <button type="button" class="ghost small" data-cat-act="none">Desmarcar</button>
    </div>
    <div class="cat-list">${rows || `<p class="muted small">Nenhum vídeo com esses filtros.</p>`}</div>
    <div class="cat-plan">
      <label>Começar em<input type="date" data-cat-f="start" value="${esc(f.start)}"></label>
      <label>Horário<input type="time" data-cat-f="time" value="${esc(f.time)}"></label>
      <label>Ritmo<select data-cat-f="every">
        ${[["1", "1 por dia"], ["2", "1 a cada 2 dias"], ["3", "1 a cada 3 dias"], ["7", "1 por semana"]]
          .map(([v, l]) => `<option value="${v}" ${f.every === v ? "selected" : ""}>${l}</option>`).join("")}
      </select></label>
      <label>Tags<select data-cat-f="profile"><option value="">Sem perfil (tags padrão)</option>${profOpts}</select></label>
    </div>
    <div class="row wrap cat-mode" role="radiogroup" aria-label="Como os vídeos entram na fila">
      <label class="inline"><input type="radio" name="cat-mode-${esc(r.id)}" value="ready" data-cat-f="mode" ${f.mode === "ready" ? "checked" : ""}>Aprovados: depois de iniciados, sobem sozinhos no horário, com os dados do YouTube</label>
      <label class="inline"><input type="radio" name="cat-mode-${esc(r.id)}" value="draft" data-cat-f="mode" ${f.mode === "draft" ? "checked" : ""}>Rascunhos com a data marcada: você revisa cada um</label>
    </div>
    <div class="row space wrap cat-foot">
      <p class="small cat-sum">${icon("clock")}${esc(catalogSummary(r))}</p>
      <button type="button" class="primary" data-cat-act="schedule" ${n ? "" : "disabled"}>${icon("plus")}Pôr ${n} vídeo${n === 1 ? "" : "s"} na espera</button>
    </div>
  </article>`;
}

/** Desenha a seção. Sem `force`, só redesenha se o catálogo mudou (não apaga o que você está mexendo). */
function renderCatalog(force = false) {
  const box = $("#catalog");
  if (!box) return;
  const sig = JSON.stringify(catalog.requests) + "|" + state.queue.items.map((i) => `${i.yt?.id || youtubeId(i.url)}:${i.status}`).join(",");
  if (!force && sig === catalog.sig) return;
  catalog.sig = sig;
  box.classList.toggle("hidden", !catalog.requests.length || !state.token);
  box.innerHTML = catalog.requests.length
    ? `<h2>Catálogo antigo</h2><p class="muted small">Escolha os vídeos e o ritmo. Cada um vai para a lista de espera com a data de publicação marcada; nada começa até você clicar em Iniciar.</p>
       ${catalog.requests.map(catalogCard).join("")}`
    : "";
}

function updateCatalogFoot(card, r) {
  const n = chosenIds(r).length;
  card.querySelector(".cat-sum").innerHTML = icon("clock") + esc(catalogSummary(r));
  const b = card.querySelector('[data-cat-act="schedule"]');
  b.disabled = !n;
  b.innerHTML = `${icon("plus")}Pôr ${n} vídeo${n === 1 ? "" : "s"} na espera`;
}

async function scheduleCatalog(r, btn) {
  const ids = chosenIds(r);
  const slots = catalogSlots(r, ids.length);
  if (!ids.length || slots.length < ids.length) { toast("Confira a data de início.", true); return; }
  const f = formOf(r);
  const prof = (profiles.list || []).find((p) => p.name === f.profile);
  const tags = prof ? parseTags(prof.tags.join(",")) : [];
  btn.disabled = true;
  try {
    await mutateQueue((q) => {
      const have = new Set(q.items.map((i) => i.yt?.id || youtubeId(i.url)));
      ids.forEach((vid, k) => {
        if (have.has(vid)) return;
        q.items.push({
          id: newId(), url: `https://www.youtube.com/watch?v=${vid}`, status: "waiting", auto_approve: f.mode === "ready",
          created_at: new Date().toISOString(), title: "", desc: "", tags, tid: 171, copyright: 1, cover: "youtube",
          publish_at: slots[k].toISOString(), catalog: r.id,
        });
      });
    }, `fila: catálogo, ${ids.length} vídeo(s) na lista de espera`);
    await mutateCatalog((list) => { const i = list.findIndex((x) => x.id === r.id); if (i >= 0) list.splice(i, 1); },
      `catálogo: ${r.id} agendado`);
    delete catalog.sel[r.id];
    delete catalog.form[r.id];
    toast(`${ids.length} vídeo(s) na lista de espera, com datas de ${fmtSlot(slots[0])} até ${fmtSlot(slots[ids.length - 1])}. Nada começa até você clicar em Iniciar.`);
  } catch (e) {
    toast(e.message, true);
    btn.disabled = false;
  }
}

function initCatalog() {
  const box = $("#catalog");
  box.addEventListener("change", (e) => {
    const card = e.target.closest(".cat");
    const r = card && catalog.requests.find((x) => x.id === card.dataset.cat);
    if (!r) return;
    if (e.target.dataset.catPick) {
      const s = selOf(r);
      e.target.checked ? s.add(e.target.dataset.catPick) : s.delete(e.target.dataset.catPick);
      updateCatalogFoot(card, r);
      return;
    }
    const k = e.target.dataset.catF;
    if (!k) return;
    formOf(r)[k] = e.target.type === "checkbox" ? e.target.checked : e.target.value;
    if (k === "order" || k === "hideShort") renderCatalog(true);
    else updateCatalogFoot(card, r);
  });
  box.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-cat-act]");
    if (!b) return;
    const card = b.closest(".cat");
    const r = catalog.requests.find((x) => x.id === card.dataset.cat);
    if (!r) return;
    const act = b.dataset.catAct;
    if (act === "all" || act === "none") {
      const s = selOf(r);
      const q = takenIds(r);
      for (const e2 of orderedEntries(r).flatMap((g) => g.list)) {
        if (act === "all" && !q.has(e2.id)) s.add(e2.id); else s.delete(e2.id);
      }
      renderCatalog(true);
    } else if (act === "schedule") {
      scheduleCatalog(r, b);
    } else if (act === "relist") {
      mutateCatalog((list) => { const x = list.find((y) => y.id === r.id); if (x) Object.assign(x, { status: "new", error: null }); },
        `catálogo: listar de novo ${r.id}`).catch((err) => toast(err.message, true));
    } else if (act === "remove") {
      mutateCatalog((list) => { const i = list.findIndex((x) => x.id === r.id); if (i >= 0) list.splice(i, 1); },
        `catálogo: descartar ${r.id}`).catch((err) => toast(err.message, true));
    }
  });
}
