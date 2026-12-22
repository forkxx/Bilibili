"use strict";
// Últimos vídeos do canal: os vídeos mais recentes do seu canal do YouTube (sem Shorts nem VODs de live)
// que ainda não estão na fila
// (em nenhum status) nem na conta da Bilibili, numa lista própria na tela inicial.
// data/youtube.json é gravado pelo workflow (worker/yt_recent.py, feed RSS público do canal).
// Usa as funções e o estado de app.js (carregado depois deste arquivo).
// Botão "Atualizar": dispara .github/workflows/atualizar-recentes.yml, que lê o canal na hora.

const RECENT_PATH = "data/youtube.json";
const RECENT_EVERY = 5 * 60 * 1000;
const RECENT_WORKFLOW = "atualizar-recentes.yml"; // botão "Atualizar": busca no YouTube na hora
const RECENT_WAIT = 4 * 60 * 1000;
const recent = { data: null, loadedAt: 0, sig: "", busy: false, refreshing: 0 };

async function loadRecent(force = false) {
  if (!force && Date.now() - recent.loadedAt < RECENT_EVERY) return;
  recent.loadedAt = Date.now();
  try {
    const f = await gh(`/contents/${RECENT_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    recent.data = JSON.parse(b64decodeUtf8(f.content));
  } catch (_) { /* ainda não existe: o workflow cria na próxima execução */ }
}

/** Só vídeos normais: Shorts e VODs de transmissão ao vivo não entram nessa lista. */
const isRegular = (v) => !v.short && !v.live;

/** Situação do vídeo: item da fila, BV da conta da Bilibili e se ainda pode entrar na espera. */
function recentState(v) {
  const it = queuedByVid(v.id);
  if (it) return { it, bv: it.bvid || onBili(it), free: false };
  const bv = biliMatchDur(v.id, v.title, v.duration);
  return { it: null, bv, free: !bv };
}

function recentBadge(v, s) {
  if (s.it?.status === "done") return badgeHtml("Enviado", "done", "check");
  if (s.it) {
    const [label, cls, ic] = STATUS[s.it.status] || ["Na fila", "info", "dot"];
    return s.bv ? `<span class="wbadge onbili" title="Já está na sua conta da Bilibili (${esc(s.bv)})">já na Bilibili</span>` : badgeHtml(label, cls, ic);
  }
  if (s.bv) return `<span class="wbadge onbili" title="Já está na sua conta da Bilibili (${esc(s.bv)})">já na Bilibili</span>`;
  return `<span class="wbadge new">ainda não está na Bilibili</span>`;
}

function recentTile(v) {
  const s = recentState(v);
  const thumb = `https://i.ytimg.com/vi/${encodeURIComponent(v.id)}/mqdefault.jpg`;
  const yt = `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`;
  const bvHref = s.bv && s.bv !== "?" ? `https://www.bilibili.com/video/${encodeURIComponent(s.bv)}` : "";
  let acts;
  if (s.free) {
    acts = `<button class="primary bili small" data-ract="start">${icon("up")}Subir</button>
      <button class="ghost small" data-ract="wait" aria-label="Pôr na lista de espera" title="Pôr na lista de espera">${icon("plus")}<span class="tile-lbl">Espera</span></button>`;
  } else if (s.it?.status === "waiting" && !s.bv) {
    acts = `<button class="primary bili small" data-ract="edit">${icon("up")}Subir</button>`;
  } else if (s.it && s.it.status !== "done") {
    acts = `<button class="ghost small" data-ract="goto">${icon("list")}Ver na fila</button>`;
  } else {
    acts = bvHref ? `<a class="btn ghost small" href="${esc(bvHref)}" target="_blank" rel="noopener">${icon("external")}Ver na Bilibili</a>` : "";
  }
  return `<article class="item tile rtile" data-vid="${esc(v.id)}" aria-labelledby="rt-${esc(v.id)}">
      <div class="tile-cover"><a class="thumb" href="${esc(yt)}" target="_blank" rel="noopener" tabindex="-1" aria-hidden="true">
        <img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.parentNode.classList.add('noimg')">
      </a>
      ${acts ? `<div class="tile-acts">${acts}</div>` : ""}</div>
      <h3 id="rt-${esc(v.id)}" class="clamp" title="${esc(v.title)}"><a href="${esc(yt)}" target="_blank" rel="noopener">${esc(v.title)}</a></h3>
      <span class="muted small">${v.published ? timeHtml(v.published, fmtAgo(v.published)) : ""}</span>
      ${recentBadge(v, s)}
    </article>`;
}

function renderRecent(force = false) {
  const box = $("#recent");
  if (!box) return;
  const d = recent.data;
  const all = d?.videos || [];
  const vids = all.filter(isRegular);
  const sig = JSON.stringify(d) + `|${recent.refreshing}|${bili.checkedAt}|${!!state.token}|${state.loadedOnce}|${!!state.cached}|` +
    state.queue.items.map((i) => `${i.yt?.id || youtubeId(i.url)}:${i.status}:${i.bvid || ""}`).join(",");
  if (!force && sig === recent.sig) return;
  recent.sig = sig;
  box.classList.toggle("hidden", !state.token || !(state.loadedOnce || state.cached));
  // Só mostra o que ainda falta: some o que já está na fila (qualquer status) ou na conta da Bilibili
  const free = vids.filter((v) => recentState(v).free);
  const done = vids.length - free.length;
  const when = d?.checked_at ? `atualizado ${timeHtml(d.checked_at, fmtAgo(d.checked_at))}` : "";
  const head = `<div class="row space wrap recent-head">
      <div>
        <h2 id="recent-h">Últimos vídeos do canal</h2>
        <p class="muted small">${[d?.channel ? esc(d.channel) + " no YouTube" : "", when].filter(Boolean).join(" · ")}</p>
      </div>
      <div class="row wrap recent-tools">
        ${recent.refreshing
          ? `<button type="button" class="ghost small recent-refresh loading" aria-disabled="true" title="Buscando os últimos vídeos no YouTube">${icon("refresh")}Atualizando…</button>`
          : `<button type="button" class="ghost small recent-refresh" data-ract="refresh" title="Busca agora os últimos vídeos do canal no YouTube (sem esperar a próxima execução)">${icon("refresh")}Atualizar</button>`}
        ${free.length > 1 ? `<button type="button" class="ghost small" data-ract="wait-all">${icon("plus")}Pôr os ${free.length} que faltam na espera</button>` : ""}
      </div>
    </div>`;
  if (!d) {
    box.innerHTML = head + `<p class="muted small recent-empty">A lista aparece depois da próxima execução da fila (de hora em hora), ou clique em <b>Processar agora</b>.</p>`;
    return;
  }
  const hidden = done > 0 ? `<p class="muted small recent-note">${done === 1 ? "1 vídeo recente já está" : `${done} vídeos recentes já estão`} na fila ou na Bilibili e não aparece${done === 1 ? "" : "m"} aqui.</p>` : "";
  let body;
  if (free.length) body = `<div class="recent-row">${free.map(recentTile).join("")}</div>` + hidden;
  else if (!vids.length) body = `<p class="muted small recent-empty">Nenhum vídeo recente no canal.</p>`;
  else body = `<div class="recent-empty recent-alldone">${icon("check")}<div><b>Tudo em dia.</b><br><span class="muted small">${vids.length === 1 ? "O vídeo recente do canal já está" : `Os ${vids.length} vídeos recentes do canal já estão`} na fila ou na Bilibili.</span></div></div>`;
  box.innerHTML = head + body;
}

/** Põe vídeos na lista de espera, na hora: saem da seção no clique e a gravação vai por trás. `list` = [{ id, title, duration }].
 * Com `open`, abre a revisão do vídeo; sem, mostra o aviso com Desfazer (cliques seguidos viram uma gravação só).
 * `extra` entra em cada item novo (ex.: { kind: "short" } para os Shorts do YouTube). */
function waitVideos(list, { open = false, extra = {}, titleOf = (v) => v.title } = {}) {
  // A lista mostra o mais novo primeiro: entra do mais antigo para o mais novo
  const items = [...list].reverse().map((v) => {
    const full = titleOf(v) || "";
    const title = fitTitle(gamePrefix(full)).title;
    return {
      id: newId(), url: `https://www.youtube.com/watch?v=${v.id}`, status: "waiting", auto_approve: false,
      created_at: new Date().toISOString(), title, desc: title, tags: [], tid: 171, copyright: 1, cover: "youtube",
      publish_at: null, full_title: full, ...(v.duration ? { dur: v.duration } : {}), ...extra,
    };
  });
  const add = (q) => {
    const have = new Set(q.items.map((i) => i.yt?.id || youtubeId(i.url)));
    for (const it of items) if (!have.has(youtubeId(it.url))) q.items.push(structuredClone(it));
  };
  const n = items.length;
  const message = `fila: ${n} ${extra.kind === "short" ? "Short(s) do YouTube" : "vídeo(s) do canal"} na lista de espera`;
  if (open) {
    saveNow(add, message, { run: false, name: items[0].title });
    const it = queuedByVid(list[0].id);
    if (it) openEditor(it.id); // revisa as informações e aprova; só então começa
    return;
  }
  const name = items[0].title.length > 46 ? `${items[0].title.slice(0, 45).trim()}…` : items[0].title;
  later(add, message, n === 1 ? `Na lista de espera: ${name}` : `${n} ${extra.kind === "short" ? "Shorts" : "vídeos"} na lista de espera.`, { run: false, batch: "espera" });
}

// ------------------------------------------------------------------ marcar vários (Sugestões e Shorts)
// Caixinha em cada capa e uma barra embaixo com "Tirar" e "Pôr na espera": tudo numa gravação só.
const picks = { suggest: new Set(), ytshorts: new Set(), last: null };
const PICK_LISTS = {
  suggest: { all: () => sug.data?.videos || [], free: (v) => sugFree(v), wait: (l) => waitVideos(l), hide: (l) => sugHide(l) },
  ytshorts: { all: () => yts.data?.videos || [], free: (v) => ytsFree(v), wait: (l) => ytsWait(l), hide: (l) => ytsHide(l) },
};
const pickBox = (key, v) => `<label class="pick tpick" title="Marcar (Shift+clique marca um intervalo)"><input type="checkbox" data-tpick${picks[key].has(v.id) ? " checked" : ""}><span class="sr-only">Marcar ${esc(v.title)}</span></label>`;

function pickedVideos() {
  for (const [key, l] of Object.entries(PICK_LISTS)) {
    if (!picks[key].size) continue;
    const list = l.all().filter((v) => picks[key].has(v.id) && l.free(v));
    if (list.length) return { key, list };
    picks[key].clear(); // saíram da lista nesse meio-tempo
  }
  return null;
}

function renderPickBar() {
  let bar = $("#tpickbar");
  const cur = state.selected.size ? null : pickedVideos();
  document.querySelectorAll("#suggest, #ytshorts").forEach((b) => b.classList.toggle("picking", cur?.key === b.id));
  document.body.classList.toggle("has-tpick", !!cur);
  if (!cur) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "tpickbar";
    bar.className = "bulk tpickbar";
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Vídeos marcados");
    document.body.appendChild(bar);
    bar.addEventListener("click", (e) => {
      const act = e.target.closest("[data-tp]")?.dataset.tp;
      const now = act && pickedVideos();
      if (!now) return;
      picks[now.key].clear();
      if (act === "clear") clearPickMarks();
      else PICK_LISTS[now.key][act](now.list);
      renderPickBar();
    });
  }
  const n = cur.list.length;
  bar.innerHTML = `<p class="bulk-n"><b>${n} marcado${n === 1 ? "" : "s"}</b><button type="button" class="link-btn small" data-tp="clear">Desmarcar</button></p>
    <div class="bulk-btns"><button type="button" class="ghost small" data-tp="hide">${icon("x")}Tirar</button>
      <button type="button" class="primary small" data-tp="wait">${icon("plus")}Pôr ${n === 1 ? "na espera" : `os ${n} na espera`}</button></div>`;
}
const clearPickMarks = () => document.querySelectorAll("[data-tpick]:checked").forEach((c) => { c.checked = false; });

/** Clique na caixinha de uma capa (Shift marca o intervalo). */
function initPicks(box) {
  const set = picks[box.id];
  box.addEventListener("click", (e) => {
    const cb = e.target.closest("[data-tpick]");
    if (!cb) return;
    const other = box.id === "suggest" ? "ytshorts" : "suggest"; // uma seção por vez
    if (picks[other].size) { picks[other].clear(); clearPickMarks(); cb.checked = true; }
    const ids = [...box.querySelectorAll("[data-vid]")].map((el) => el.dataset.vid);
    const id = cb.closest("[data-vid]").dataset.vid;
    const from = e.shiftKey ? ids.indexOf(picks.last) : -1, to = ids.indexOf(id);
    const range = from >= 0 ? ids.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
    range.forEach((x) => { if (cb.checked) set.add(x); else set.delete(x); });
    if (range.length > 1) box.querySelectorAll("[data-tpick]").forEach((c) => { c.checked = set.has(c.closest("[data-vid]").dataset.vid); });
    picks.last = id;
    renderPickBar();
  });
}

const recentSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Botão "Atualizar": dispara o workflow que lê o canal no YouTube (ignorando o que estava guardado) e
 * espera o data/youtube.json novo chegar no repositório. Shorts e VODs de live saem da lista na hora. */
async function refreshRecent() {
  if (recent.refreshing) return;
  const before = recent.data?.checked_at || "";
  const started = Date.now();
  recent.refreshing = started;
  renderRecent(true);
  try {
    await gh(`/actions/workflows/${RECENT_WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
    let fresh = false;
    while (Date.now() - started < RECENT_WAIT) {
      await recentSleep(6000);
      await loadRecent(true);
      const at = recent.data?.checked_at;
      if (at && at !== before && new Date(at).getTime() >= started - 60000) { fresh = true; break; }
    }
    if (!fresh) throw new Error("O YouTube não respondeu a tempo. Tente de novo em alguns minutos.");
    await loadBiliList().catch(() => {});
    toast("Últimos vídeos do canal atualizados.");
  } catch (err) {
    toast(err.status === 404 ? "O workflow de atualização ainda não está no repositório." : err.message, true);
  } finally {
    recent.refreshing = 0;
    renderRecent(true);
  }
}

function initRecent() {
  const box = $("#recent");
  if (!box) return;
  box.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-ract]");
    if (!btn) return;
    const act = btn.dataset.ract;
    if (act === "refresh") { refreshRecent(); return; }
    const vid = btn.closest("[data-vid]")?.dataset.vid;
    if (act === "goto" || act === "edit") {
      const it = queuedByVid(vid);
      if (!it) return;
      if (act === "edit") { openEditor(it.id); return; }
      state.filter = it.status === "waiting" ? "waiting" : it.status === "done" ? "done" : "active";
      render();
      const el = document.querySelector(`#queue .item[data-id="${CSS.escape(it.id)}"]`) || $("#queue-wrap");
      el.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center" });
      return;
    }
    const all = recent.data?.videos || [];
    const list = act === "wait-all" ? all.filter((v) => isRegular(v) && recentState(v).free) : all.filter((v) => v.id === vid);
    if (list.length) waitVideos(list, { open: act === "start" });
  });
}
