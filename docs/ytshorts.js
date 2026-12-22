"use strict";
// Shorts do YouTube: os Shorts do seu canal que ainda não estão na Bilibili, numa seção própria da tela
// inicial (separada dos vídeos longos). A Bilibili não tem um envio separado para vídeos curtos: o vídeo
// vertical sobe pelo envio normal e aparece no feed vertical do app (竖屏). Por isso os Shorts entram na
// mesma fila, com "kind": "short" (o workflow monta uma capa 16:9 com o quadro vertical no meio).
// data/yt-shorts.json é gravado pelo workflow yt-shorts.yml (worker/yt_shorts.py).
// Usa as funções e o estado de app.js, recent.js e suggest.js.

const YTS_PATH = "data/yt-shorts.json";
const YTS_HIDDEN_PATH = "data/yt-shorts-hidden.json"; // Shorts que você tirou da seção (nunca voltam)
const YTS_EVERY = 10 * 60 * 1000;
const YTS_WORKFLOW = "yt-shorts.yml";
const YTS_WAIT = 20 * 60 * 1000;
const YTS_PAGE = 30;
const YTS_SORT_KEY = "vitrine.ytsSort"; // "new" | "views"
const ytsHidden = { list: [], sha: null };
const yts = { data: null, loadedAt: 0, sig: "", busy: false, refreshing: 0, show: YTS_PAGE,
  sort: localStorage.getItem(YTS_SORT_KEY) === "views" ? "views" : "new" };

/** Título para a Bilibili: sem as hashtags #shorts/#short do YouTube. */
const ytsTitle = (t) => String(t || "").replace(/(^|\s)#shorts?\b/gi, " ").replace(/\s{2,}/g, " ").trim();

async function loadYtShorts(force = false) {
  if (!force && Date.now() - yts.loadedAt < YTS_EVERY) return;
  yts.loadedAt = Date.now();
  try {
    const f = await gh(`/contents/${YTS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    yts.data = JSON.parse(b64decodeUtf8(f.content));
  } catch (_) { /* ainda não existe: o workflow cria na primeira execução */ }
  await loadYtsHidden().catch(() => {});
}

async function loadYtsHidden() {
  try {
    const f = await gh(`/contents/${YTS_HIDDEN_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    ytsHidden.list = JSON.parse(b64decodeUtf8(f.content)).hidden || [];
    ytsHidden.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    ytsHidden.list = [];
    ytsHidden.sha = null;
  }
}

/** Lê a versão mais nova da lista de tirados, aplica `fn` e grava. Repete em caso de conflito. */
async function mutateYtsHidden(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await loadYtsHidden();
    fn(ytsHidden.list);
    try {
      const body = { message, branch: BRANCH, content: b64encodeUtf8(JSON.stringify({ hidden: ytsHidden.list }, null, 1) + "\n") };
      if (ytsHidden.sha) body.sha = ytsHidden.sha;
      const res = await gh(`/contents/${YTS_HIDDEN_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      ytsHidden.sha = res.content.sha;
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

const ytsIsHidden = (id) => ytsHidden.list.some((h) => h.id === id);

async function ytsSetHidden(v, hide) {
  const prev = ytsHidden.list.slice();
  const entry = { id: v.id, title: v.title, at: new Date().toISOString() };
  ytsHidden.list = hide ? [...ytsHidden.list.filter((h) => h.id !== v.id), entry] : ytsHidden.list.filter((h) => h.id !== v.id);
  renderYtShorts(true);
  try {
    await mutateYtsHidden((list) => {
      const i = list.findIndex((h) => h.id === v.id);
      if (hide && i < 0) list.push(entry);
      if (!hide && i >= 0) list.splice(i, 1);
    }, hide ? `shorts: tirar ${v.id} da seção` : `shorts: devolver ${v.id} à seção`);
    renderYtShorts(true);
  } catch (err) {
    ytsHidden.list = prev;
    renderYtShorts(true);
    toast(err.message, true);
  }
}

/** Ainda falta mandar? (não foi enviado, não está na fila em nenhum status e você não tirou) */
const ytsFree = (v) => !v.sent && !ytsIsHidden(v.id) && !queuedByVid(v.id) && !biliMatch(v.id, v.title);

function ytsSorted(list) {
  const out = list.slice();
  if (yts.sort === "views") out.sort((a, b) => (b.views || 0) - (a.views || 0));
  else out.sort((a, b) => String(b.published || "").localeCompare(String(a.published || "")));
  return out;
}

function ytsTile(v) {
  const id = encodeURIComponent(v.id);
  const yt = `https://www.youtube.com/shorts/${id}`;
  const nums = [v.views ? `${fmtCount(v.views)} views` : "", v.published ? fmtAgo(v.published) : ""].filter(Boolean).join(" · ");
  return `<article class="item tile rtile ytstile" data-vid="${esc(v.id)}" aria-labelledby="ys-${esc(v.id)}">
      <div class="tile-cover"><a class="thumb" href="${esc(yt)}" target="_blank" rel="noopener" tabindex="-1" aria-hidden="true">
        <img src="https://i.ytimg.com/vi/${esc(id)}/oardefault.jpg" alt="" loading="lazy"
          onerror="if(!this.dataset.f){this.dataset.f=1;this.src='https://i.ytimg.com/vi/${esc(id)}/hqdefault.jpg'}else{this.parentNode.classList.add('noimg')}">
      </a>
      ${v.duration ? `<span class="sug-dur">${fmtDur(v.duration)}</span>` : ""}
      <div class="tile-acts">
        <button class="primary bili small" data-yact="start">${icon("up")}Subir</button>
        <button class="ghost small" data-yact="wait" aria-label="Pôr na lista de espera" title="Pôr na lista de espera">${icon("plus")}<span class="tile-lbl">Espera</span></button>
        <button class="ghost small sug-hide" data-yact="hide" aria-label="Tirar desta seção" title="Tirar desta seção (não volta mais)">${icon("x")}<span class="tile-lbl">Tirar</span></button>
      </div></div>
      <h3 id="ys-${esc(v.id)}" class="clamp" title="${esc(v.title)}"><a href="${esc(yt)}" target="_blank" rel="noopener">${esc(ytsTitle(v.title) || v.title)}</a></h3>
      <span class="muted small">${esc(nums)}</span>
    </article>`;
}

function renderYtShorts(force = false) {
  const box = $("#ytshorts");
  if (!box) return;
  const d = yts.data;
  const sig = JSON.stringify(d?.checked_at) + `|${(d?.videos || []).length}|${ytsHidden.list.length}|${yts.sort}|${yts.show}|${yts.refreshing}|${bili.checkedAt}|${!!state.token}|${state.loadedOnce}|${!!state.cached}|` +
    state.queue.items.map((i) => `${i.yt?.id || youtubeId(i.url)}:${i.status}`).join(",");
  if (!force && sig === yts.sig) return;
  yts.sig = sig;
  box.classList.toggle("hidden", !state.token || !(state.loadedOnce || state.cached));
  const all = d?.videos || [];
  const free = ytsSorted(all.filter(ytsFree));
  const show = free.slice(0, yts.show);
  const when = d?.checked_at ? `atualizado ${timeHtml(d.checked_at, fmtAgo(d.checked_at))}` : "";
  const sub = [d?.channel ? `${esc(d.channel)} no YouTube` : "", all.length ? `${all.length} Shorts no canal` : "", when].filter(Boolean).join(" · ");
  const head = `<div class="row space wrap recent-head">
      <div>
        <h2 id="ytshorts-h">Shorts do YouTube</h2>
        <p class="muted small">${sub || "Os Shorts do canal que ainda não estão na Bilibili"}</p>
      </div>
      <div class="row wrap recent-tools">
        <div class="seg" role="group" aria-label="Ordem">
          ${[["new", "Mais recentes"], ["views", "Mais vistos"]].map(([k, label]) => `<button type="button" data-yact="sort" data-k="${k}" aria-pressed="${yts.sort === k}">${label}</button>`).join("")}
        </div>
        ${yts.refreshing
          ? `<button type="button" class="ghost small recent-refresh loading" aria-disabled="true" title="Lendo os Shorts do canal">${icon("refresh")}Atualizando…</button>`
          : `<button type="button" class="ghost small recent-refresh" data-yact="refresh" title="Lê de novo os Shorts do canal e o que já está na Bilibili">${icon("refresh")}Atualizar</button>`}
        ${show.length > 1 ? `<button type="button" class="ghost small" data-yact="wait-all">${icon("plus")}Pôr ${show.length === free.length ? `os ${show.length}` : `estes ${show.length}`} na espera</button>` : ""}
      </div>
    </div>`;
  if (!d) {
    box.innerHTML = head + `<p class="muted small recent-empty">A lista aparece depois que o workflow <b>Shorts do YouTube</b> rodar. Clique em <b>Atualizar</b> para rodar agora (leva alguns minutos).</p>`;
    ytsScrollToHash();
    return;
  }
  const mine = all.filter((v) => ytsIsHidden(v.id)).length;
  const sent = all.length - free.length - mine;
  const notes = [];
  if (sent) notes.push(`${sent === 1 ? "1 Short já está" : `${sent} Shorts já estão`} na fila ou na Bilibili e não aparece${sent === 1 ? "" : "m"} aqui.`);
  if (mine) notes.push(`${mine === 1 ? "1 Short tirado" : `${mine} Shorts tirados`} por você.`);
  notes.push("A Bilibili não tem um envio separado para Shorts: o vídeo vertical sobe pelo envio normal e aparece no feed vertical do app. A capa 16:9 é montada com o quadro vertical no meio, e o #shorts sai do título.");
  let body;
  if (show.length) {
    body = `<div class="recent-row ytshorts-row">${show.map(ytsTile).join("")}</div>`;
    if (free.length > show.length) body += `<p class="recent-more"><button type="button" class="ghost small" data-yact="more">Mostrar mais ${Math.min(YTS_PAGE, free.length - show.length)} (faltam ${free.length - show.length})</button></p>`;
  } else if (!all.length) body = `<p class="muted small recent-empty">Nenhum Short encontrado no canal.</p>`;
  else body = `<div class="recent-empty recent-alldone">${icon("check")}<div><b>Tudo em dia.</b><br><span class="muted small">Os Shorts do canal já estão na fila ou na Bilibili.</span></div></div>`;
  box.innerHTML = head + body + `<p class="muted small recent-note">${notes.join(" ")}</p>`;
  ytsScrollToHash();
}

/** Link "Shorts" do topo (./#ytshorts): a seção só aparece depois de carregar, então rola até ela aí. */
let ytsScrolled = false;
function ytsScrollToHash() {
  if (ytsScrolled || location.hash !== "#ytshorts") return;
  const box = $("#ytshorts");
  if (!box || box.classList.contains("hidden")) return;
  ytsScrolled = true;
  requestAnimationFrame(() => box.scrollIntoView({ behavior: "auto", block: "start" }));
}
window.addEventListener("hashchange", () => { ytsScrolled = false; ytsScrollToHash(); });

/** Botão "Atualizar": dispara o workflow e espera o data/yt-shorts.json novo. */
async function refreshYtShorts() {
  if (yts.refreshing) return;
  const before = yts.data?.checked_at || "";
  const started = Date.now();
  yts.refreshing = started;
  renderYtShorts(true);
  try {
    await gh(`/actions/workflows/${YTS_WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
    toast("Lendo os Shorts do canal. Leva alguns minutos; pode continuar usando o site.");
    let fresh = false;
    while (Date.now() - started < YTS_WAIT) {
      await recentSleep(10000);
      await loadYtShorts(true);
      const at = yts.data?.checked_at;
      if (at && at !== before && new Date(at).getTime() >= started - 60000) { fresh = true; break; }
    }
    if (!fresh) throw new Error("A leitura ainda não terminou. A lista nova aparece sozinha quando ficar pronta.");
    await loadBiliList().catch(() => {});
    toast("Shorts do YouTube atualizados.");
  } catch (err) {
    toast(err.status === 404 ? "O workflow de Shorts ainda não está no repositório." : err.message, true);
  } finally {
    yts.refreshing = 0;
    renderYtShorts(true);
  }
}

function initYtShorts() {
  const box = $("#ytshorts");
  if (!box) return;
  box.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-yact]");
    if (!btn || yts.busy) return;
    const act = btn.dataset.yact;
    if (act === "refresh") { refreshYtShorts(); return; }
    if (act === "sort") {
      yts.sort = btn.dataset.k === "views" ? "views" : "new";
      localStorage.setItem(YTS_SORT_KEY, yts.sort);
      yts.show = YTS_PAGE;
      renderYtShorts(true);
      return;
    }
    if (act === "more") { yts.show += YTS_PAGE; renderYtShorts(true); return; }
    const all = yts.data?.videos || [];
    const vid = btn.closest("[data-vid]")?.dataset.vid;
    const v = all.find((x) => x.id === vid);
    if (act === "hide") {
      if (!v) return;
      ytsSetHidden(v, true);
      toast("Tirado da seção de Shorts. Ele não volta mais.", { action: { label: "Desfazer", fn: () => ytsSetHidden(v, false) } });
      return;
    }
    const list = act === "wait-all" ? ytsSorted(all.filter(ytsFree)).slice(0, yts.show) : v ? [v] : [];
    if (!list.length) return;
    yts.busy = true;
    btn.disabled = true;
    try {
      const titles = new Map(list.map((x) => [x.id, ytsTitle(x.title) || x.title]));
      const id = await recentWait(list.map((x) => x.id), titles, { kind: "short" });
      renderYtShorts(true);
      renderRecent(true);
      if (act === "start" && id) openEditor(id); // revisa as informações e aprova; só então começa
      else toast(`${list.length === 1 ? "1 Short" : `${list.length} Shorts`} na lista de espera. Clique em Subir para revisar e começar.`);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    } finally {
      yts.busy = false;
    }
  });
}
