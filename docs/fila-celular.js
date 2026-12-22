"use strict";
// Fila no celular: linhas compactas, um botão por vídeo com o resto no painel ⋯, seleção segurando o dedo,
// seções resumidas, tela de revisão em lista e o que chega pelo "Compartilhar" do Android.
// Usa as funções e o estado de app.js (carregado depois) e os painéis de mobile.js. No computador nada muda.

const PAGE_SIZE = 30;

// ------------------------------------------------------------------ situação no topo e números
function phoneStatus(kind, run, attn) {
  const waiting = outbox.size();
  const rows = healthRows().map(({ name, lvl, text }) => ({ name, lvl, text }));
  const lvl = rows.some((r) => r.lvl === "bad") ? "bad" : rows.some((r) => r.lvl === "warn") ? "warn" : "ok";
  const pubs = state.queue.items.filter((i) => i.publish_at && new Date(i.publish_at).getTime() > Date.now() && ["ready", "done"].includes(i.status))
    .map((i) => i.publish_at).sort();
  const next = `Próxima execução automática por volta das ${hhmm(nextCron())}.${pubs.length ? ` Próxima publicação ${fmtAhead(pubs[0])}.` : ""}`
    + (waiting ? ` ${waiting === 1 ? "1 mudança espera" : `${waiting} mudanças esperam`} a internet para ser enviada${waiting === 1 ? "" : "s"}.` : "");
  const base = { next, rows };
  if (state.offline) M.setStatus({ ...base, level: "warn", label: "Sem internet" });
  else if (kind === "run") M.setStatus({ ...base, level: "run", label: run.status === "in_progress" ? "Executando" : "Começando" });
  else if (kind === "fail" || lvl === "bad") M.setStatus({ ...base, level: "bad", label: kind === "fail" ? "Falhou" : "Conexão" });
  else if (attn || lvl === "warn") M.setStatus({ ...base, level: "warn", label: attn ? `${attn} com aviso` : "Atenção" });
  else M.setStatus({ ...base, level: "ok", label: "Em dia" });
}

/** Uma linha de atalhos no lugar dos quatro cartões; número zero não aparece. */
function phoneStats(v, pct) {
  const chip = (n, label, attrs, tag = "button") => (n ? `<${tag} ${tag === "button" ? 'type="button" ' : ""}class="m-chip" ${attrs}><b>${n}</b> ${label}</${tag}>` : "");
  return chip(v.up, `enviando${pct}`, 'data-goto="active"')
    + chip(v.pend - v.up, `pendente${v.pend - v.up === 1 ? "" : "s"}`, 'data-goto="active"')
    + chip(v.week, "na semana", 'data-goto="done"')
    + chip(v.cuts, `corte${v.cuts === 1 ? "" : "s"} pronto${v.cuts === 1 ? "" : "s"}`, 'href="shorts.html"', "a");
}

// ------------------------------------------------------------------ busca, meses e "mostrar mais"
function phoneQueueTools(all) {
  const box = $("#queue-search");
  const show = ["done", "all"].includes(state.filter) && all.filter(FILTERS[state.filter]).length > 10;
  box.classList.toggle("hidden", !show);
  if (!show && state.q) { state.q = ""; $("#queue-q").value = ""; }
  if (state.shownFor !== state.filter) { state.shownFor = state.filter; state.shown = PAGE_SIZE; }
}

function phoneFilter(items) {
  if (!state.q) return items;
  const words = norm(state.q).split(/\s+/).filter(Boolean);
  return items.filter((i) => { const t = norm(`${i.title || ""} ${i.yt?.title || ""}`); return words.every((w) => t.includes(w)); });
}

/** Enviados por mês, 30 por vez. No celular e no computador; cada um com a sua linha (`row`). */
function phoneDoneHtml(list, row = phoneItemHtml) {
  const items = [...list].sort((a, b) => String(b.uploaded_at || "").localeCompare(String(a.uploaded_at || "")));
  const month = (i) => {
    if (!i.uploaded_at) return "Sem data";
    const d = new Date(i.uploaded_at);
    const m = d.toLocaleDateString("pt-BR", { month: "long" });
    return m[0].toUpperCase() + m.slice(1) + (d.getFullYear() === new Date().getFullYear() ? "" : ` de ${d.getFullYear()}`);
  };
  const total = {};
  items.forEach((i) => { total[month(i)] = (total[month(i)] || 0) + 1; });
  let last = "", html = "";
  for (const i of items.slice(0, state.shown)) {
    const m = month(i);
    if (m !== last) { html += `<h4 class="grp m-month">${m} <b>${total[m]}</b></h4>`; last = m; }
    html += row(i);
  }
  const left = items.length - state.shown;
  return html + (left > 0 ? `<button type="button" class="ghost m-more" data-mact="more">Mostrar mais ${Math.min(PAGE_SIZE, left)} <span class="muted">(faltam ${left})</span></button>` : "");
}

// ------------------------------------------------------------------ linha do vídeo
function phoneItemHtml(i) {
  const [label, cls, ic] = STATUS[i.status] || [i.status, "draft", "dot"];
  const thumb = i.cover && !["youtube", "none"].includes(i.cover) ? repoFileUrl(i.cover) : ytThumb(i);
  const vid = youtubeId(i.url);
  const title = i.title || i.yt?.title || (i.status === "new" ? "Buscando dados do vídeo…" : i.url);
  const needsTitle = !i.title && !i.yt?.title && i.status === "waiting" && vid;
  const auto = autoInfo(i), bv = onBili(i), dur = fmtDuration(i.yt?.duration);
  const r = i.status === "done" ? i.review : null;
  const badRev = ["rejected", "blocked", "failed"].includes(r?.kind);
  const meta = [];
  if (i.status === "done") {
    const [rl, rc, ri] = REVIEW_KIND[r?.kind] || ["Enviado", "done", "check"];
    meta.push(badgeHtml(rl.replace(" na Bilibili", ""), rc, ri));
    if (i.uploaded_at) meta.push(timeHtml(i.uploaded_at, new Date(i.uploaded_at).toLocaleDateString("pt-BR", { day: "numeric", month: "short" }).replace(".", "").replace(" de ", " ")));
  } else if (i.status === "waiting") {
    const b = waitBadges(i);
    if (b) meta.push(b);
    if (!b && i.created_at) meta.push(timeHtml(i.created_at, fmtAgo(i.created_at)));
  } else {
    meta.push(auto ? `<span class="badge up-badge"><span class="up-dot" aria-hidden="true"></span>${esc(auto.badge)}</span>` : badgeHtml(label, cls, ic));
    if (i.publish_at && i.status === "ready") meta.push(timeHtml(i.publish_at, fmtAhead(i.publish_at)));
  }
  const eta = etaHtml(i);
  const notes = [];
  if (eta) notes.push(eta);
  if (aheadHtml(i)) notes.push(aheadHtml(i));
  const busy = i.status === "uploading" || busyTarget(i);
  if (i.step && !busy && i.status !== "error") notes.push(esc(i.step));
  if (i.status === "draft" && dupOf(i)) notes.push(`Já está na sua conta da Bilibili (${bvLink(i.dup_bvid)}); não vai subir sozinho.`);
  else if (bv && i.status !== "done") notes.push(`Já está na Bilibili: ${bv === "?" ? "BV desconhecido" : bvLink(bv)}`);
  if (i.status === "ready" && i.next_try_at) notes.push(`Nova tentativa ${esc(fmtAhead(i.next_try_at))}`);
  let main = "";
  if (i.status === "waiting") main = `<button class="${bv ? "ghost" : "primary bili"} small" data-act="start">${icon("up")}Subir</button>`;
  else if (i.status === "draft" && !dupOf(i)) main = `<button class="primary bili small" data-act="approve">${icon("up")}Subir</button>`;
  else if (i.status === "draft") main = `<button class="ghost small" data-act="unwait">Remover</button>`;
  else if (i.status === "error") main = `<button class="primary small" data-act="retry">${icon("refresh")}Tentar de novo</button>`;
  else if (i.status === "done" && i.bvid) main = `<a class="btn ghost small" href="https://www.bilibili.com/video/${esc(i.bvid)}" target="_blank" rel="noopener">Ver na Bilibili</a>`;
  const extra = [
    auto ? autoBoxHtml(auto) : "",
    busy ? progressHtml(i) : "",
    notes.length ? `<p class="meta notes">${notes.join('<span class="sep" aria-hidden="true"></span>')}</p>` : "",
    i.status === "draft" && i.dup_bvid ? twinHtml(i) : "",
    badRev ? reviewHtml(i) : "",
    targetsHtml(i),
    i.status === "error" ? errorHtml(i.error, i.run_url) : "",
  ].join("");
  return `<article class="item m-item${auto ? " auto" : ""}${state.selected.has(i.id) ? " sel" : ""}" data-id="${esc(i.id)}" aria-labelledby="t-${esc(i.id)}">
      <div class="thumb${thumb ? "" : " noimg"}">
        ${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" draggable="false" onerror="this.parentNode.classList.add('noimg')">` : ""}
        ${dur && i.status !== "uploading" ? `<span class="dur"><span class="sr-only">Duração </span>${dur}</span>` : ""}
        ${thumbRingHtml(i)}<span class="m-tick" aria-hidden="true">${icon("check")}</span>
      </div>
      <div class="body">
        <h3 id="t-${esc(i.id)}" class="clamp"${needsTitle ? ` data-oembed="${esc(vid)}"` : ""}>${i.kind === "short" ? `<span class="wbadge kind-short">Short</span> ` : ""}${i.origin === "editor" ? `<span class="wbadge kind-editor">Editor</span> ` : ""}${esc(title)}</h3>
        <div class="m-row"><p class="meta">${meta.join("")}</p>${main}</div>
      </div>
      <button type="button" class="ghost icon-only m-dots" data-mact="menu" aria-label="Mais opções de ${esc(title)}">${icon("dots")}</button>
      ${extra.trim() ? `<div class="m-extra">${extra}</div>` : ""}
    </article>`;
}

/** Tudo o que dá para fazer com o vídeo, no painel ⋯. */
function phoneItemMenu(id) {
  const i = state.queue.items.find((x) => x.id === id);
  if (!i) return;
  const bv = onBili(i), job = shortsJobFor(i);
  const cuts = (job?.clips || []).filter((c) => c.status !== "rejected").length;
  const done = i.status === "done", dup = i.status === "draft" && dupOf(i);
  M.sheet({ title: i.title || i.yt?.title || i.url, items: [
    i.status === "waiting" && { v: "start", label: bv ? "Subir mesmo assim" : "Revisar e subir", icon: "up" },
    dup && { v: "approve", label: "Enviar mesmo assim", sub: "Já existe na sua conta da Bilibili", icon: "up" },
    i.status !== "uploading" && i.status !== "waiting" && { v: "edit", label: "Editar", sub: "Título, tags, thumb e publicação", icon: "pen" },
    { v: "cuts", label: !job ? "Procurar cortes para Shorts" : ["new", "analyzing"].includes(job.status) ? "Cortes (analisando)" : `Ver os cortes${cuts ? ` (${cuts})` : ""}`, icon: "cut" },
    i.status === "ready" && { v: "unapprove", label: "Voltar a rascunho", icon: "left" },
    i.status === "new" && i.auto_approve && { v: "noautoup", label: "Cancelar o envio", icon: "x" },
    done && i.review && { v: "recheck-review", label: "Conferir a análise da Bilibili", icon: "refresh" },
    done && { label: "Fazer story", sub: "Com a capa e o modelo Novo vídeo no canal", icon: "image", href: storyUrl(i) },
    done && !i.targets?.facebook && { v: "facebook", label: "Postar no Facebook", icon: "up" },
    done && { v: "reupload", label: "Enviar de novo", sub: "Volta para rascunho para você revisar", icon: "refresh" },
    { label: "Abrir no YouTube", icon: "yt", href: i.url, blank: true },
    needsAttention(i) && { v: "dismiss", label: "Dispensar o aviso", sub: "Volta se aparecer outro problema", icon: "x" },
    bv && !done && { v: "mark-sent", label: "Marcar como enviado", icon: "check" },
    i.status === "waiting" || dup ? { v: "unwait", label: "Tirar da lista", icon: "trash", cls: "danger" }
      : i.status !== "uploading" && { v: "remove", label: "Tirar da lista", sub: done ? "Na Bilibili nada muda" : "", icon: "trash", cls: "danger" },
  ], pick: (v, b) => itemAction(id, v, b) });
}

// ------------------------------------------------------------------ seleção segurando o dedo
function phoneBulk(bar, sel) {
  const n = sel.length, all = visibleIds().length;
  const rev = sel.filter((i) => !["uploading", "done"].includes(i.status)).length;
  bar.innerHTML = `<div class="mb-top"><button type="button" class="ghost icon-only" data-bulk="clear" aria-label="Limpar seleção">${icon("x")}</button>
      <b>${n} selecionado${n === 1 ? "" : "s"}</b>${n < all ? `<button type="button" class="ghost small" data-bulk="all">Todos</button>` : ""}</div>
    <div class="mb-btns"><button type="button" class="ghost" data-bulk="more">${icon("dots")}Mais</button>
      <button type="button" class="ghost danger" data-bulk="delete">${icon("trash")}Tirar</button>
      ${rev ? `<button type="button" class="primary" data-bulk="review">${rev === 1 ? "Revisar" : `Revisar os ${rev}`}</button>` : ""}</div>`;
  bar.dataset.html = "";
  bar.classList.remove("hidden");
}
function phoneBulkMore(sel) {
  const n = (f) => sel.filter(f).length;
  const drafts = n((i) => i.status === "draft" && !dupOf(i)), ready = n((i) => i.status === "ready"), attn = n(needsAttention);
  const items = [
    drafts && { v: "approve", label: `Aprovar e subir (${drafts})`, sub: "Sem abrir a revisão", icon: "up" },
    ready && { v: "unapprove", label: `Voltar a rascunho (${ready})`, icon: "left" },
    attn && { v: "dismiss", label: `Dispensar avisos (${attn})`, icon: "x" },
    { v: "all", label: "Selecionar todos os da lista", icon: "list" },
  ];
  M.sheet({ title: `${sel.length} selecionado${sel.length === 1 ? "" : "s"}`, items, pick: (v) => bulkAction(v) });
}
/** Revisa vários em sequência: a ordem do "próximo" é a dos escolhidos. */
function openEditorList(ids) {
  ids = ids.filter((id) => state.queue.items.find((i) => i.id === id)?.status !== "done");
  if (!ids.length) { toast("Os vídeos escolhidos já foram enviados.", true); return; }
  const order = visibleIds().filter((id) => ids.includes(id));
  state.selected.clear();
  syncPicks();
  state.edList = order;
  openEditor(order[0]);
}

function initPhoneQueue() {
  const box = $("#queue");
  let press = null, held = 0;
  const toggle = (id) => {
    if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
    syncPicks();
  };
  const cancel = () => { clearTimeout(press?.t); press = null; };
  box.addEventListener("pointerdown", (e) => {
    const el = e.target.closest(".m-item");
    if (!M.on() || !el || e.target.closest("button, a, summary")) return;
    press = { x: e.clientX, y: e.clientY, t: setTimeout(() => {
      press = null;
      held = Date.now();
      navigator.vibrate?.(15);
      toggle(el.dataset.id);
    }, 450) };
  });
  box.addEventListener("pointermove", (e) => { if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) cancel(); });
  ["pointerup", "pointercancel"].forEach((t) => box.addEventListener(t, cancel));
  box.addEventListener("contextmenu", (e) => { if (M.on() && e.target.closest(".m-item") && !e.target.closest("a")) e.preventDefault(); });
  // Antes do clique normal da lista: com algo selecionado, tocar marca ou desmarca
  box.addEventListener("click", (e) => {
    const act = e.target.closest("[data-mact]")?.dataset.mact;
    if (act === "more") { state.shown += PAGE_SIZE; render(); return; }
    if (!M.on()) return;
    const el = e.target.closest(".m-item");
    if (!el) return;
    if (Date.now() - held < 600) { e.stopPropagation(); e.preventDefault(); return; }
    if (state.selected.size) { e.stopPropagation(); e.preventDefault(); toggle(el.dataset.id); return; }
    if (act === "menu" || !e.target.closest("button, a, summary, .err-box, details")) { e.stopPropagation(); phoneItemMenu(el.dataset.id); }
  }, true);
  let t;
  $("#queue-q").addEventListener("input", (e) => {
    clearTimeout(t);
    t = setTimeout(() => { state.q = e.target.value.trim(); state.shown = PAGE_SIZE; render(); }, 200);
  });
  document.addEventListener("vitrine:tela", () => { recent.sig = sug.sig = yts.sig = ""; if (state.queue.items.length) render(); });
}

// ------------------------------------------------------------------ últimos vídeos, sugestões e Shorts em uma linha cada
function initPhoneSections() {
  const info = {
    recent: () => ["Últimos vídeos", (recent.data?.videos || []).filter((v) => isRegular(v) && recentState(v).free).length, "para subir"],
    suggest: () => ["Sugestões", Math.min(SUG_SHOW, (sug.data?.videos || []).filter(sugFree).length), "vídeos do canal"],
    ytshorts: () => ["Shorts do YouTube", (yts.data?.videos || []).filter(ytsFree).length, "fora da Bilibili"],
  };
  const paint = (box) => {
    if (!M.on() || box.querySelector(":scope > .m-sum") || !box.children.length) return;
    const [name, n, what] = info[box.id]();
    const open = box.classList.contains("m-open");
    const imgs = [...box.querySelectorAll(".rtile .thumb img")].slice(0, 2).map((im) => `<img src="${esc(im.src)}" alt="" loading="lazy">`).join("");
    box.classList.add("m-col");
    box.insertAdjacentHTML("afterbegin", `<button type="button" class="m-sum" aria-expanded="${open}">
        <span class="ms-l"><b>${name}</b><small>${n ? `${n} ${what}` : "Tudo em dia"}</small></span>
        ${n ? `<span class="m-sum-im" aria-hidden="true">${imgs}</span><span class="m-sum-go">${open ? "Fechar" : n > 1 ? `Ver ${box.id === "suggest" ? "as" : "os"} ${n}` : "Ver"}</span>` : icon(open ? "down" : "right")}</button>`);
    if (box.id === "suggest") {
      const g = box.querySelector('.sug-game [aria-pressed="true"]'), f = box.querySelector('.sug-filter [aria-pressed="true"]');
      const active = [g, f].filter((b) => b && b.dataset.g !== "all" && b.dataset.f !== "all").map((b) => b.firstChild.textContent.trim());
      box.querySelector(".recent-tools")?.insertAdjacentHTML("afterbegin", `<button type="button" class="ghost small m-filter">${icon("search")}Filtrar${active.length ? `: ${esc(active.join(", "))}` : ""}</button>`);
      box.querySelectorAll(".sug-why").forEach((ul) => { const k = ul.children.length - 1; if (k > 0) ul.dataset.more = `mais ${k}`; });
    }
  };
  for (const id of Object.keys(info)) {
    const box = $(`#${id}`);
    new MutationObserver(() => paint(box)).observe(box, { childList: true });
    box.addEventListener("click", (e) => {
      if (e.target.closest(".m-sum")) {
        const open = box.classList.toggle("m-open");
        box.querySelector(".m-sum").remove();
        box.querySelector(".m-filter")?.remove();
        paint(box);
        if (open) box.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
      } else if (e.target.closest(".m-filter")) phoneSuggestFilter(box);
      else if (M.on()) e.target.closest(".sug-why")?.classList.toggle("open");
    });
  }
  if (location.hash === "#ytshorts") $("#ytshorts").classList.add("m-open");
}
/** Jogo, tipo de thumb e atualizar num painel só: cada linha aciona o botão que já existe na seção. */
function phoneSuggestFilter(box) {
  const rows = (sel) => [...box.querySelectorAll(sel)].map((b, n) => ({ sel, n, b }));
  const list = [...rows(".sug-game button"), ...rows(".sug-filter button")];
  const row = ({ b }, k) => `<button type="button" class="ms-row" data-v="${k}" aria-pressed="${b.getAttribute("aria-pressed")}"><span class="ms-l"><b>${esc(b.firstChild.textContent.trim())}</b></span><span class="muted">${esc(b.querySelector("b")?.textContent || "")}</span>${b.getAttribute("aria-pressed") === "true" ? icon("check") : ""}</button>`;
  const cut = rows(".sug-game button").length;
  M.sheet({ title: "Filtrar sugestões", html: `<h3 class="ms-h">Jogo</h3>${list.slice(0, cut).map((x, k) => row(x, k)).join("")}
      <h3 class="ms-h">Thumb</h3>${list.slice(cut).map((x, k) => row(x, k + cut)).join("")}
      <div class="ms-btns"><button type="button" class="ghost" data-v="refresh">${icon("refresh")}Analisar o canal de novo</button></div>`,
    pick: (v) => (v === "refresh" ? box.querySelector("[data-sact=refresh]") : list[Number(v)]?.b)?.click() });
}

// ------------------------------------------------------------------ revisão em lista
const SECS = { titulo: "Título e descrição", tags: "Tags", cat: "Categoria", thumb: "Thumb", pub: "Publicação", adv: "Avançado" };
const SEC_TAB = { titulo: "texto", tags: "texto", cat: "texto", thumb: "thumb", pub: "pub", adv: "adv" };
let secOff = null;

/** Abre uma parte da revisão em tela cheia; sem nome, volta para a lista. */
function phoneSec(sec) {
  const form = $("#ed-form");
  if (!sec) { secOff?.(); secOff = null; }
  else {
    selectTab(SEC_TAB[sec]);
    if (!secOff) secOff = M.layer(() => { secOff = null; phoneSec(""); });
  }
  form.dataset.sec = sec || "";
  $("#ed-sec-t").textContent = SECS[sec] || "";
  $(".ed-scroll").scrollTop = 0;
  if (!sec) commitTagInput();
  phoneChecklist();
  growTitle();
}

/** Perfil de tags do mesmo jogo do título (ex.: 【魔兽争霸3】 -> WC3). */
function profileForTitle() {
  const t = `${$("#ed-title").value} `;
  const raw = `${state.editing?.yt?.title || ""} `;
  const rule = GAME_PREFIX_RULES.findIndex(([pat, prefix], n) => t.trimStart().startsWith(prefix) || GAME_PREFIXES[n][0].test(t) || GAME_PREFIXES[n][0].test(raw));
  if (rule < 0) return -1;
  const [pat, prefix] = GAME_PREFIX_RULES[rule];
  const short = GAME_TAG_BUTTONS.find(([, p]) => p === prefix)?.[0].toLowerCase();
  const rx = new RegExp(`^(?:${pat})$`, "i");
  return profiles.list.findIndex((p) => rx.test(p.name.trim()) || p.name.trim().toLowerCase() === short);
}

// Na lista do app da Bilibili cabem umas duas linhas: perto de 23 caracteres chineses ou 46 letras (valor aproximado)
const TITLE_FITS = 46;
function titleCut(t) {
  let w = 0;
  const ch = Array.from(t);
  for (let n = 0; n < ch.length; n++) {
    w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/.test(ch[n]) ? 2 : 1;
    if (w > TITLE_FITS) return [ch.slice(0, n).join(""), ch.slice(n).join("")];
  }
  return [t, ""];
}

function phoneChecklist() {
  const it = state.editing, box = $("#ed-check");
  if (!it || !box || !M.on()) return;
  const title = $("#ed-title").value.trim(), tags = editorTags();
  const [head, tail] = titleCut(title);
  $("#ed-cut").innerHTML = tail ? `Na lista do app costuma aparecer só até: <b>${esc(head)}</b><span class="muted">${esc(tail)}</span>` : title ? "Cabe inteiro na lista do app." : "";
  const n = profiles.loaded && !tags.length ? profileForTitle() : -1;
  const tid = Number($("#ed-tid-num").value), cat = CAT_LIST.find((c) => c.v === tid);
  const cover = radio("ed-cover"), when = radio("ed-when") === "schedule";
  const at = $("#ed-publish").value;
  const noCover = cover === "custom" && !state.coverFile && (!it.cover || it.cover === "youtube");
  const rows = [
    ["titulo", !!title, title ? (tail ? "Pode aparecer cortado na lista" : `${title.length} de 80 letras`) : "Falta o título"],
    ["tags", tags.length > 0, tags.length ? tags.join(", ") : n >= 0 ? `Nenhuma. Usar o perfil ${profiles.list[n].name}?` : "Nenhuma. Vai só a tag padrão"],
    ["cat", !!tid, tid ? (cat ? cat.name : `Número ${tid}`) : "Falta escolher"],
    ["thumb", !noCover, noCover ? "Falta escolher a imagem" : cover === "zh" ? "Traduzida para chinês" : cover === "custom" ? "Outra imagem" : "Original do YouTube"],
    ["pub", !when || !!at, `${radio("ed-copyright") === "2" ? "Repost" : "Original"} · ${when ? (at ? fmtAhead(new Date(at).toISOString()) : "falta a data") : "assim que enviar"}${$("#ed-pf-facebook").checked ? " · Facebook" : ""}`],
  ];
  box.innerHTML = rows.map(([k, ok, text]) => `<div class="ck${ok ? "" : " miss"}">
      <button type="button" class="ck-go" data-sec-go="${k}"><span class="ck-i">${icon(ok ? "check" : "alert")}</span>
        <span class="ms-l"><b>${k === "titulo" ? "Título" : SECS[k]}</b><small>${esc(text)}</small></span>${icon("right")}</button>
      ${k === "tags" && n >= 0 ? `<button type="button" class="primary small" data-prof-use="${n}">Usar</button>` : ""}</div>`).join("")
    + `<button type="button" class="ck-adv" data-sec-go="adv">Opções avançadas${icon("right")}</button>`;
}

function growTitle() {
  const el = $("#ed-title");
  el.style.height = "auto";
  if (el.scrollHeight) el.style.height = `${el.scrollHeight + 2}px`;
}

/** Perfis: o do jogo do vídeo vem primeiro, e apagar fica em "Gerenciar". */
function phoneProfiles(box) {
  const first = profileForTitle();
  const cur = editorTags().join(",").toLowerCase();
  const order = profiles.list.map((_, n) => n).sort((a, b) => (b === first) - (a === first));
  if (!order.length) return;
  box.innerHTML = order.map((n) => {
    const p = profiles.list[n], on = !!cur && p.tags.join(",").toLowerCase() === cur;
    return `<button type="button" class="m-chip${n === first ? " first" : ""}${on ? " on" : ""}" data-prof="${n}" aria-pressed="${on}">${on ? icon("check") : ""}${esc(p.name)} <span class="muted">${p.tags.length}</span></button>`;
  }).join("") + `<button type="button" class="link-btn small" data-prof-manage>Gerenciar</button>`;
}
function manageProfiles() {
  M.sheet({ title: "Perfis de tags", html: profiles.list.map((p, n) => `<div class="mp-row"><span class="ms-l"><b>${esc(p.name)}</b><small>${esc(p.tags.join(", "))}</small></span>
      <button type="button" class="ghost small" data-v="ren:${n}">Renomear</button>
      <button type="button" class="ghost small danger" data-v="del:${n}">Apagar</button></div>`).join(""),
    pick: (v) => {
      const [act, n] = v.split(":");
      const p = profiles.list[Number(n)];
      if (!p) return;
      if (act === "del") { if (confirm(`Apagar o perfil "${p.name}"?`)) removeProfile(Number(n)); return; }
      const name = (prompt("Novo nome do perfil", p.name) || "").trim().slice(0, 40);
      if (!name || name === p.name) return;
      if (profiles.list.some((x) => x.name.toLowerCase() === name.toLowerCase() && x !== p)) { toast("Já existe um perfil com esse nome.", true); return; }
      mutateProfiles((list) => { const x = list.find((y) => y.name === p.name); if (x) x.name = name; }, `perfis de tags: renomear ${p.name}`)
        .then(() => toast("Perfil renomeado.")).catch((e) => toast(e.message, true));
    } });
}

// Rascunho das mudanças não salvas, guardado neste aparelho
const DRAFT = "vitrine.rascunho.";
const draftCovers = new Map(); // a imagem escolhida só fica na memória
const editorFields = () => [...document.querySelectorAll("#ed-form input, #ed-form textarea, #ed-form select")]
  .filter((el) => el.type !== "file" && el.id && !["prof-name", "cat-search", "ed-tag-new", "ed-tzh-hint", "ed-tzh-answer", "ed-tzh-prompt", "ed-zh-answer", "ed-zh-prompt"].includes(el.id));
const DRAFT_RADIOS = ["ed-copyright", "ed-cover", "ed-when"];

function keepDraft(it) {
  const vals = Object.fromEntries(editorFields().map((el) => [el.id, el.type === "checkbox" ? el.checked : el.value]));
  DRAFT_RADIOS.forEach((r) => { vals[r] = radio(r); });
  try { localStorage.setItem(DRAFT + it.id, JSON.stringify(vals)); } catch (_) { return false; }
  if (state.coverFile) draftCovers.set(it.id, state.coverFile);
  return true;
}
function dropDraft(id) { localStorage.removeItem(DRAFT + id); draftCovers.delete(id); }
function restoreDraft(it) {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(DRAFT + it.id) || "null"); } catch (_) { /* estragado */ }
  if (!d) return;
  editorFields().forEach((el) => { if (el.id in d) { if (el.type === "checkbox") el.checked = d[el.id]; else el.value = d[el.id]; } });
  DRAFT_RADIOS.forEach((r) => { if (d[r]) radio(r, d[r]); });
  if (draftCovers.has(it.id)) state.coverFile = draftCovers.get(it.id);
  else if (d["ed-cover"] === "custom" && (!it.cover || it.cover === "youtube")) radio("ed-cover", "youtube");
  renderTagPills(); renderProfiles(); renderCatPicker(); updateCounters(); syncEditorVisibility(); updatePreview();
  toast("Voltei com as mudanças que você não tinha salvado.", { action: { label: "Descartar", fn: () => { dropDraft(it.id); if (state.editing === it) openEditor(it.id, true); } } });
}

function phoneEditorMenu() {
  const it = state.editing;
  if (!it) return;
  const next = !$("#ed-approve-next").classList.contains("hidden");
  M.sheet({ title: "Opções da revisão", items: [
    it.status !== "done" && { v: "save", label: "Salvar rascunho", sub: "Guarda sem aprovar", icon: "check" },
    next && { v: "approve", label: it.status === "ready" ? "Salvar e fechar" : "Aprovar e fechar", icon: "up" },
    { label: "Abrir o vídeo no YouTube", icon: "yt", href: it.url, blank: true },
    { v: "delete", label: "Tirar da fila", icon: "trash", cls: "danger" },
  ], pick: (v) => $({ save: "#ed-save", approve: "#ed-approve", delete: "#ed-delete" }[v]).click() });
}

function initPhoneEditor() {
  const dlg = $("#editor");
  $("#ed-sec-back").onclick = () => phoneSec("");
  $("#ed-sec-ok").onclick = () => { document.activeElement?.blur(); phoneSec(""); };
  $("#ed-more").onclick = phoneEditorMenu;
  $("#ed-check").addEventListener("click", (e) => {
    const use = e.target.closest("[data-prof-use]");
    if (use) { applyProfile(Number(use.dataset.profUse)); phoneChecklist(); return; }
    const go = e.target.closest("[data-sec-go]");
    if (go) phoneSec(go.dataset.secGo);
  });
  $("#tag-profiles").addEventListener("click", (e) => { if (e.target.closest("[data-prof-manage]")) manageProfiles(); });
  // Título numa caixa que cresce: Enter não quebra a linha
  $("#ed-title").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); if (M.on()) e.target.blur(); } });
  $("#ed-title").addEventListener("input", (e) => {
    if (/[\r\n]/.test(e.target.value)) e.target.value = e.target.value.replace(/\s*[\r\n]+\s*/g, " ");
    growTitle();
    phoneChecklist();
  });
  ["input", "change"].forEach((t) => $("#ed-form").addEventListener(t, () => phoneChecklist()));
  // Fechou com mudanças sem salvar: guarda e oferece reabrir (roda antes de app.js limpar o estado do editor)
  dlg.addEventListener("close", () => {
    secOff?.(); secOff = null;
    const it = state.editing;
    if (!M.on() || !it || state.edDone || !editorDirty()) return;
    commitTagInput();
    if (keepDraft(it)) setTimeout(() => toast("Suas mudanças ficaram guardadas.", { action: { label: "Reabrir", fn: () => openEditor(it.id) } }), 0);
  });
}

// ------------------------------------------------------------------ Compartilhar do Android
/** O YouTube manda o link em `text`; o endereço é limpo para não repetir ao recarregar. */
function takeShared() {
  const p = new URLSearchParams(location.search);
  if (!["share_title", "share_text", "share_url"].some((k) => p.has(k))) return;
  const text = `${p.get("share_url") || ""} ${p.get("share_text") || ""} ${p.get("share_title") || ""}`;
  history.replaceState(history.state, "", location.pathname);
  const links = [...new Set(text.match(/https?:\/\/\S+/g) || [])].filter((l) => youtubeId(l) || catalogUrl(l));
  if (!links.length) { toast("O que você compartilhou não tem um link do YouTube.", true); return; }
  $("#add-urls").value = links.join("\n");
  renderLinkPreviews();
  growAdd();
  if (!state.token) { toast("Configure o token primeiro. O link ficou na caixa de adicionar.", true); return; }
  state.filter = "waiting";
  addUrls();
}
