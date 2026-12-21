"use strict";
// Sugestões para a Bilibili: os 50 vídeos do seu canal do YouTube (catálogo inteiro, sem Shorts nem
// VODs de live) com mais chance de ir bem na Bilibili e que ainda não estão na fila nem na conta.
// data/suggestions.json é gravado pelo workflow sugestoes.yml (worker/yt_suggest.py): nota de 0 a 100
// pelos números do YouTube + encaixe na Bilibili, motivos e quanto texto tem na thumb (OCR).
// Mostra vídeos com e sem thumb limpa (selo em cada um); o filtro Todas / Thumb limpa / Com texto escolhe quais.
// Usa as funções e o estado de app.js e recent.js (carregados antes/depois deste arquivo).

const SUG_PATH = "data/suggestions.json";
const SUG_EVERY = 10 * 60 * 1000;
const SUG_WORKFLOW = "sugestoes.yml";
const SUG_WAIT = 25 * 60 * 1000;
const SUG_SHOW = 50;
const SUG_FILTER_KEY = "vitrine.sugFilter"; // "all" | "clean" | "text"
const SUG_HIDDEN_PATH = "data/suggestions-hidden.json"; // vídeos que você tirou da lista (nunca voltam)
const sugHidden = { list: [], sha: null };
const sug = { data: null, loadedAt: 0, sig: "", busy: false, refreshing: 0, filter: ["clean", "text"].includes(localStorage.getItem(SUG_FILTER_KEY)) ? localStorage.getItem(SUG_FILTER_KEY) : "all" };

async function loadSuggest(force = false) {
  if (!force && Date.now() - sug.loadedAt < SUG_EVERY) return;
  sug.loadedAt = Date.now();
  try {
    const f = await gh(`/contents/${SUG_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    sug.data = JSON.parse(b64decodeUtf8(f.content));
  } catch (_) { /* ainda não existe: o workflow cria na primeira execução */ }
  await loadSugHidden().catch(() => {});
}

async function loadSugHidden() {
  try {
    const f = await gh(`/contents/${SUG_HIDDEN_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    sugHidden.list = JSON.parse(b64decodeUtf8(f.content)).hidden || [];
    sugHidden.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    sugHidden.list = [];
    sugHidden.sha = null;
  }
}

/** Lê a versão mais nova da lista de tirados, aplica `fn` e grava. Repete em caso de conflito. */
async function mutateSugHidden(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await loadSugHidden();
    fn(sugHidden.list);
    try {
      const body = { message, branch: BRANCH, content: b64encodeUtf8(JSON.stringify({ hidden: sugHidden.list }, null, 1) + "\n") };
      if (sugHidden.sha) body.sha = sugHidden.sha;
      const res = await gh(`/contents/${SUG_HIDDEN_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      sugHidden.sha = res.content.sha;
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

const sugIsHidden = (id) => sugHidden.list.some((h) => h.id === id);

/** Tira (ou devolve, com undo) um vídeo da lista de sugestões. A lista anda e traz o próximo. */
async function sugSetHidden(v, hide) {
  const prev = sugHidden.list.slice();
  sugHidden.list = hide ? [...sugHidden.list.filter((h) => h.id !== v.id), { id: v.id, title: v.title, at: new Date().toISOString() }]
    : sugHidden.list.filter((h) => h.id !== v.id);
  renderSuggest(true);
  try {
    await mutateSugHidden((list) => {
      const i = list.findIndex((h) => h.id === v.id);
      if (hide && i < 0) list.push({ id: v.id, title: v.title, at: new Date().toISOString() });
      if (!hide && i >= 0) list.splice(i, 1);
    }, hide ? `sugestões: tirar ${v.id} da lista` : `sugestões: devolver ${v.id} à lista`);
    renderSuggest(true);
  } catch (err) {
    sugHidden.list = prev;
    renderSuggest(true);
    toast(err.message, true);
  }
}

/** Ainda pode ir para a Bilibili? (não está na fila em nenhum status nem na conta) */
const sugFree = (v) => !sugIsHidden(v.id) && !queuedByVid(v.id) && !biliMatchDur(v.id, v.title, v.duration);
const sugClean = (v) => !!v.thumb?.clean;
const SUG_FILTERS = { all: () => true, clean: sugClean, text: (v) => !sugClean(v) };

function fmtCount(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(".0", "").replace(".", ",") + " mi";
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(".0", "").replace(".", ",") + " mil";
  return String(n);
}

const fmtDur = (s) => {
  s = Math.round(Number(s) || 0);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}` : `${m}:${String(ss).padStart(2, "0")}`;
};

function sugThumbBadge(v) {
  const t = v.thumb;
  if (!t) return `<span class="wbadge sug-unk" title="A thumb ainda não foi analisada">thumb não analisada</span>`;
  const words = t.words?.length ? ` · lido: “${t.words.join(" ")}”` : "";
  if (t.clean) return `<span class="wbadge sug-clean" title="${esc(`Texto em ${t.text_pct}% da thumb${words}`)}">${icon("image")}thumb limpa</span>`;
  return `<span class="wbadge old" title="${esc(`Texto em ${t.text_pct}% da thumb${words}`)}">texto na thumb</span>`;
}

function sugTile(v, rank) {
  const thumb = `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`;
  const yt = `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`;
  const reasons = v.reasons || [];
  const nums = [`${fmtCount(v.views)} views`, v.likes != null ? `${fmtCount(v.likes)} curtidas` : "", v.published ? fmtAgo(v.published) : ""]
    .filter(Boolean).join(" · ");
  return `<article class="item tile rtile stile" data-vid="${esc(v.id)}" aria-labelledby="st-${esc(v.id)}">
      <div class="tile-cover"><a class="thumb" href="${esc(yt)}" target="_blank" rel="noopener" tabindex="-1" aria-hidden="true">
        <img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">
      </a>
      <span class="sug-rank" aria-label="${rank}º lugar">#${rank}</span>
      <span class="sug-score" title="Nota de 0 a 100 (números do YouTube + encaixe na Bilibili)">${esc(v.score)}</span>
      ${v.duration ? `<span class="sug-dur">${fmtDur(v.duration)}</span>` : ""}
      <div class="tile-acts">
        <button class="primary bili small" data-sact="start">${icon("up")}Subir</button>
        <button class="ghost small" data-sact="wait" aria-label="Pôr na lista de espera" title="Pôr na lista de espera">${icon("plus")}<span class="tile-lbl">Espera</span></button>
        <button class="ghost small sug-hide" data-sact="hide" aria-label="Tirar das sugestões" title="Tirar das sugestões (não volta mais)">${icon("x")}<span class="tile-lbl">Tirar</span></button>
      </div></div>
      <h3 id="st-${esc(v.id)}" class="clamp" title="${esc(v.title)}"><a href="${esc(yt)}" target="_blank" rel="noopener">${esc(v.title)}</a></h3>
      <span class="muted small">${esc(nums)}</span>
      ${reasons.length ? `<ul class="sug-why" title="${esc(reasons.join("\n"))}">${reasons.slice(0, 3).map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
      ${sugThumbBadge(v)}
    </article>`;
}

function renderSuggest(force = false) {
  const box = $("#suggest");
  if (!box) return;
  const d = sug.data;
  const sig = JSON.stringify(d?.checked_at) + `|${(d?.videos || []).length}|${sugHidden.list.length}|${sug.filter}|${sug.refreshing}|${bili.checkedAt}|${!!state.token}|${state.loadedOnce}|` +
    state.queue.items.map((i) => `${i.yt?.id || youtubeId(i.url)}:${i.status}`).join(",");
  if (!force && sig === sug.sig) return;
  sug.sig = sig;
  box.classList.toggle("hidden", !state.token || !state.loadedOnce);
  const all = d?.videos || [];
  const free = all.filter(sugFree);
  // "Todas": os 50 melhores, com e sem thumb limpa. Os filtros pegam os 50 melhores de cada tipo.
  const pools = Object.fromEntries(Object.entries(SUG_FILTERS).map(([k, fn]) => [k, free.filter(fn)]));
  const pool = pools[sug.filter] || pools.all;
  const show = pool.slice(0, SUG_SHOW);
  const when = d?.checked_at ? `atualizado ${timeHtml(d.checked_at, fmtAgo(d.checked_at))}` : "";
  const sub = [d?.channel ? `${esc(d.channel)} no YouTube` : "", d?.catalog ? `${d.catalog} vídeos analisados` : "", when].filter(Boolean).join(" · ");
  const head = `<div class="row space wrap recent-head">
      <div>
        <h2 id="suggest-h">Sugestões para a Bilibili</h2>
        <p class="muted small">${sub || "Os 50 vídeos do canal com mais chance de ir bem na Bilibili"}</p>
      </div>
      <div class="row wrap recent-tools">
        <div class="seg sug-filter" role="group" aria-label="Filtrar pela thumb">
          ${[["all", "Todas", "Vídeos com e sem thumb limpa"], ["clean", "Thumb limpa", "Só vídeos com pouco ou nenhum texto na thumb"],
            ["text", "Com texto", "Só vídeos com texto na thumb (ou ainda não analisada)"]]
            .map(([f, label, tip, n = Math.min(SUG_SHOW, pools[f].length)]) => `<button type="button" data-sact="filter" data-f="${f}" aria-pressed="${sug.filter === f}" title="${esc(tip)}">${label} <b>${n}</b></button>`).join("")}
        </div>
        ${sug.refreshing
          ? `<button type="button" class="ghost small recent-refresh loading" aria-disabled="true" title="Analisando o canal (leva alguns minutos)">${icon("refresh")}Atualizando…</button>`
          : `<button type="button" class="ghost small recent-refresh" data-sact="refresh" title="Analisa de novo o canal: números, vídeos já enviados e texto das thumbs">${icon("refresh")}Atualizar</button>`}
      </div>
    </div>`;
  if (!d) {
    box.innerHTML = head + `<p class="muted small recent-empty">A primeira lista aparece depois que o workflow <b>Sugestões para a Bilibili</b> rodar. Clique em <b>Atualizar</b> para rodar agora (leva alguns minutos).</p>`;
    return;
  }
  const mine = all.filter((v) => sugIsHidden(v.id)).length;
  const skipped = all.length - free.length - mine;
  const notes = [];
  if (skipped) notes.push(`${skipped === 1 ? "1 sugestão já está" : `${skipped} sugestões já estão`} na fila ou na Bilibili e ${skipped === 1 ? "foi pulada" : "foram puladas"}.`);
  if (sugHidden.list.length) notes.push(`${sugHidden.list.length === 1 ? "1 vídeo tirado" : `${sugHidden.list.length} vídeos tirados`} por você não ${sugHidden.list.length === 1 ? "aparece" : "aparecem"} mais.`);
  if (sug.filter !== "all" && pool.length && pool.length < SUG_SHOW)
    notes.push(`Só ${pool.length} dos ${free.length} candidatos ${sug.filter === "clean" ? "têm thumb limpa" : "têm texto na thumb"}.`);
  notes.push(`A nota junta views, curtidas e comentários no YouTube, o quanto o jogo e o formato rendem na sua Bilibili, jogadores conhecidos na China e a duração.`);
  let body;
  if (show.length) body = `<div class="recent-row sug-row">${show.map((v, i) => sugTile(v, i + 1)).join("")}</div>`;
  else if (sug.filter !== "all" && free.length) body = `<p class="muted small recent-empty">Nenhum dos candidatos ${sug.filter === "clean" ? "tem thumb limpa" : "tem texto na thumb"}. Escolha <b>Todas</b> para ver todos.</p>`;
  else body = `<div class="recent-empty recent-alldone">${icon("check")}<div><b>Nada a sugerir agora.</b><br><span class="muted small">Os vídeos mais promissores do canal já estão na fila ou na Bilibili. Clique em Atualizar para buscar mais.</span></div></div>`;
  box.innerHTML = head + body + `<p class="muted small recent-note">${notes.join(" ")}</p>`;
}

/** Botão "Atualizar": dispara o workflow e espera o data/suggestions.json novo. */
async function refreshSuggest() {
  if (sug.refreshing) return;
  const before = sug.data?.checked_at || "";
  const started = Date.now();
  sug.refreshing = started;
  renderSuggest(true);
  try {
    await gh(`/actions/workflows/${SUG_WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
    toast("Analisando o canal. Leva alguns minutos; pode continuar usando o site.");
    let fresh = false;
    while (Date.now() - started < SUG_WAIT) {
      await recentSleep(10000);
      await loadSuggest(true);
      const at = sug.data?.checked_at;
      if (at && at !== before && new Date(at).getTime() >= started - 60000) { fresh = true; break; }
    }
    if (!fresh) throw new Error("A análise ainda não terminou. A lista nova aparece sozinha quando ficar pronta.");
    toast("Sugestões para a Bilibili atualizadas.");
  } catch (err) {
    toast(err.status === 404 ? "O workflow de sugestões ainda não está no repositório." : err.message, true);
  } finally {
    sug.refreshing = 0;
    renderSuggest(true);
  }
}

function initSuggest() {
  const box = $("#suggest");
  if (!box) return;
  box.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-sact]");
    if (!btn || sug.busy) return;
    const act = btn.dataset.sact;
    if (act === "refresh") { refreshSuggest(); return; }
    if (act === "filter") {
      sug.filter = SUG_FILTERS[btn.dataset.f] ? btn.dataset.f : "all";
      localStorage.setItem(SUG_FILTER_KEY, sug.filter);
      renderSuggest(true);
      return;
    }
    const vid = btn.closest("[data-vid]")?.dataset.vid;
    const v = (sug.data?.videos || []).find((x) => x.id === vid);
    if (!v) return;
    if (act === "hide") {
      sugSetHidden(v, true);
      toast("Tirado das sugestões. Ele não volta mais na lista.", { action: { label: "Desfazer", fn: () => sugSetHidden(v, false) } });
      return;
    }
    sug.busy = true;
    btn.disabled = true;
    try {
      const id = await recentWait([vid], new Map([[vid, v.title]]));
      renderSuggest(true);
      renderRecent(true);
      if (act === "start" && id) openEditor(id);
      else toast("1 vídeo na lista de espera. Clique em Subir para revisar e começar.");
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    } finally {
      sug.busy = false;
    }
  });
}
