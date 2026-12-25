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
const yts = { data: null, loadedAt: 0, sig: "", refreshing: 0, show: YTS_PAGE,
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

async function ytsSetHidden(list, hide) {
  const prev = ytsHidden.list.slice();
  const ids = new Set(list.map((v) => v.id));
  const at = new Date().toISOString();
  const apply = (l) => [...l.filter((h) => !ids.has(h.id)), ...(hide ? list.map((v) => ({ id: v.id, title: v.title, at })) : [])];
  ytsHidden.list = apply(ytsHidden.list);
  renderYtShorts(true);
  yts.saving = (yts.saving || Promise.resolve()).then(async () => { // uma gravação por vez, na ordem dos cliques
    try {
      await mutateYtsHidden((l) => { l.splice(0, l.length, ...apply(l)); },
        `shorts: ${hide ? "tirar" : "devolver"} ${list.length === 1 ? list[0].id : `${list.length} Shorts`}`);
    } catch (err) {
      ytsHidden.list = prev;
      toast(err.message, true);
    }
    renderYtShorts(true);
  });
}
function ytsHide(list) {
  ytsSetHidden(list, true);
  toast(list.length === 1 ? "Tirado da seção de Shorts. Ele não volta mais." : `${list.length} Shorts tirados da seção. Eles não voltam mais.`,
    { action: { label: "Desfazer", fn: () => ytsSetHidden(list, false) } });
}
const ytsWait = (list, open = false) => waitVideos(list, { open, extra: { kind: "short" }, titleOf: (v) => ytsTitle(v.title) || v.title });

/** Ainda falta mandar? (não foi enviado, não está na fila em nenhum status e você não tirou) */
const ytsFree = (v) => !v.sent && !ytsIsHidden(v.id) && !queuedByVid(v.id) && !biliMatchDur(v.id, v.title, v.duration);

function ytsSorted(list) {
  const out = list.slice();
  if (yts.sort === "views") out.sort((a, b) => (b.views || 0) - (a.views || 0));
  else out.sort((a, b) => String(b.published || "").localeCompare(String(a.published || "")));
  return out;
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
      <h2 id="ytshorts-h" class="sr-only">Shorts do YouTube</h2>
      <div class="row wrap side-filters">
        <select class="mini-sel" data-ysel aria-label="Ordem dos Shorts">${[["new", "Mais recentes"], ["views", "Mais vistos"]].map(([k, label]) => `<option value="${k}"${yts.sort === k ? " selected" : ""}>${label}</option>`).join("")}</select>
      </div>
      <div class="row wrap recent-tools">
        ${show.length > 1 ? `<button type="button" class="ghost small" data-yact="wait-all">${icon("plus")}Pôr ${show.length === free.length ? `os ${show.length}` : `estes ${show.length}`} na espera</button>` : ""}
        ${refreshBtn("data-yact", yts.refreshing, "Ler de novo os Shorts do canal e o que já está na Bilibili")}
      </div>
    </div>`;
  if (!d) {
    box.innerHTML = head + `<p class="muted small recent-empty">A lista aparece depois que o workflow <b>Shorts do YouTube</b> rodar. Clique no botão de atualizar para rodar agora (leva alguns minutos).</p>`;
    return;
  }
  const mine = all.filter((v) => ytsIsHidden(v.id)).length;
  const sent = all.length - free.length - mine;
  const notes = sub ? [`${sub}.`] : [];
  if (sent) notes.push(`${sent === 1 ? "1 Short já está" : `${sent} Shorts já estão`} na fila ou na Bilibili e não aparece${sent === 1 ? "" : "m"} aqui.`);
  if (mine) notes.push(`${mine === 1 ? "1 Short tirado" : `${mine} Shorts tirados`} por você.`);
  notes.push("A Bilibili não tem um envio separado para Shorts: o vídeo vertical sobe pelo envio normal e aparece no feed vertical do app. A capa 16:9 é montada com o quadro vertical no meio, e o #shorts sai do título.");
  let body;
  if (show.length) {
    body = `<div class="side-list">${show.map((v) => sideRow("ytshorts", v)).join("")}</div>`;
    if (free.length > show.length) body += `<p class="recent-more"><button type="button" class="ghost small" data-yact="more">Mostrar mais ${Math.min(YTS_PAGE, free.length - show.length)} (faltam ${free.length - show.length})</button></p>`;
  } else if (!all.length) body = `<p class="muted small recent-empty">Nenhum Short encontrado no canal.</p>`;
  else body = `<div class="recent-empty recent-alldone">${icon("check")}<div><b>Tudo em dia.</b><br><span class="muted small">Os Shorts do canal já estão na fila ou na Bilibili.</span></div></div>`;
  box.innerHTML = head + body + `<p class="muted small recent-note">${notes.join(" ")}</p>`;
  renderPickBar();
}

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
  initPicks(box);
  box.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-yact]");
    if (!btn) return;
    const act = btn.dataset.yact;
    if (act === "refresh") { refreshYtShorts(); return; }
    if (act === "more") { yts.show += YTS_PAGE; renderYtShorts(true); return; }
    if (act !== "wait-all") return;
    const list = ytsSorted((yts.data?.videos || []).filter(ytsFree)).slice(0, yts.show);
    if (list.length) ytsWait(list);
  });
  box.addEventListener("change", (e) => {
    if (!e.target.matches("[data-ysel]")) return;
    yts.sort = e.target.value === "views" ? "views" : "new";
    localStorage.setItem(YTS_SORT_KEY, yts.sort);
    yts.show = YTS_PAGE;
    renderYtShorts(true);
    box.querySelector("[data-ysel]")?.focus({ preventScroll: true });
  });
}
