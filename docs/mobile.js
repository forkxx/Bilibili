"use strict";
// Celular (até 760px): menu fixo embaixo, topo fino com a situação, painéis que sobem de baixo e o botão Voltar
// do Android fechando a janela aberta. Carregado em todas as páginas logo depois de ui.js; no computador só expõe
// as funções e não muda nada na tela.

const M = (() => {
  const mq = matchMedia("(max-width: 760px)");
  const on = () => mq.matches;

  // ---------------------------------------------------------------- botão Voltar
  // Cada janela aberta (editor, painel, corte) é uma camada e ganha uma entrada no histórico. Voltar fecha a de cima
  // e a página fica onde estava. `sync` deixa o histórico do tamanho da pilha de camadas.
  const layers = [];
  let settling = false, timer = 0, leaving = 0;
  const depth = () => history.state?.vitrineLayer || 0;

  function sync() {
    clearTimeout(timer);
    if (settling || leaving) return;
    const have = depth(), want = layers.length;
    if (want > have) {
      history.scrollRestoration = "manual"; // fechar a janela não pode mexer na posição da lista
      for (let i = have + 1; i <= want; i++) history.pushState({ vitrineLayer: i }, "");
    } else if (want < have) {
      settling = true;
      history.go(want - have);
    }
  }
  /** Abre uma camada; `close` é chamado quando o Voltar fecha. Devolve a função que a tira da pilha. */
  function layer(close) {
    if (!on()) return () => {};
    const l = { close };
    layers.push(l);
    sync();
    return () => {
      const i = layers.indexOf(l);
      if (i < 0) return;
      layers.splice(i, 1);
      // Espera um instante: se outra janela abrir no lugar desta, ela aproveita a mesma entrada do histórico
      clearTimeout(timer);
      timer = setTimeout(sync, 80);
    };
  }
  addEventListener("popstate", () => {
    if (settling) settling = false;
    else while (layers.length > depth()) layers.pop().close();
    if (!depth()) history.scrollRestoration = "auto";
    sync();
  });

  /**
   * Vai para outra página. Com uma janela aberta, a página nova ocupa a entrada dela no histórico; sem isto, o
   * history.go de fechar a janela cancelava a navegação e o toque não levava a lugar nenhum. Use sempre M.go para
   * trocar de página pelo código.
   */
  function go(url) {
    const to = new URL(url, location.href);
    if (to.href.split("#")[0] === location.href.split("#")[0]) { // só a âncora muda: espera a janela sair do histórico
      const jump = () => { if (location.href === to.href) dispatchEvent(new Event("hashchange")); else location.href = to.href; };
      if (settling || depth() > layers.length) addEventListener("popstate", () => setTimeout(jump), { once: true });
      else jump();
      return;
    }
    clearTimeout(timer);
    clearTimeout(leaving);
    leaving = setTimeout(() => { leaving = 0; sync(); }, 20000); // a página nova não abriu: volta ao normal
    if (depth()) location.replace(to.href); else location.href = to.href;
  }
  // Voltou para esta página como ela estava (sem recarregar)
  addEventListener("pageshow", (e) => { if (e.persisted) { clearTimeout(leaving); leaving = 0; sync(); } });
  // Links tocados com uma janela aberta (ou fechando agora)
  document.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a || e.defaultPrevented || !depth() || (a.target && a.target !== "_self") || a.hasAttribute("download")
      || e.ctrlKey || e.metaKey || e.shiftKey || !/^https?:$/.test(a.protocol)) return;
    e.preventDefault();
    go(a.href);
  });

  /** Todo <dialog> da página vira camada enquanto estiver aberto. */
  const offs = new WeakMap();
  const dialogs = new MutationObserver((recs) => {
    for (const d of new Set(recs.map((r) => r.target))) {
      if (d.open && !offs.has(d)) offs.set(d, layer(() => d.close()));
      else if (!d.open && offs.has(d)) { offs.get(d)(); offs.delete(d); }
    }
  });
  const watchDialog = (d) => dialogs.observe(d, { attributes: true, attributeFilter: ["open"] });

  // ---------------------------------------------------------------- painel que sobe de baixo
  let sheetEl = null, sheetPick = null;
  function closeSheet() { if (sheetEl?.open) sheetEl.close(); }
  /**
   * items: [{ v, label, sub, icon, cls, href, blank, on }] ou `html` pronto.
   * Tocar num item com `v` fecha o painel e chama pick(v, elemento).
   */
  function sheet({ title = "", sub = "", items = null, html = "", pick = null, cls = "" }) {
    if (!sheetEl) {
      sheetEl = document.createElement("dialog");
      sheetEl.id = "m-sheet";
      sheetEl.setAttribute("aria-labelledby", "m-sheet-t");
      document.body.appendChild(sheetEl);
      watchDialog(sheetEl);
      sheetEl.addEventListener("click", (e) => {
        if (e.target === sheetEl || e.target.closest("[data-sheet-close]")) { closeSheet(); return; }
        const b = e.target.closest("[data-v]");
        if (!b) { if (e.target.closest("a[href]")) closeSheet(); return; }
        const fn = sheetPick;
        if (!b.hasAttribute("data-stay")) closeSheet();
        fn?.(b.dataset.v, b);
      });
    }
    const row = (i) => {
      const inner = `${i.icon ? icon(i.icon) : ""}<span class="ms-l"><b>${uiEsc(i.label)}</b>${i.sub ? `<small>${uiEsc(i.sub)}</small>` : ""}</span>${i.on ? icon("check") : ""}`;
      return i.href ? `<a class="ms-row ${i.cls || ""}" href="${uiEsc(i.href)}"${i.blank ? ' target="_blank" rel="noopener"' : ""}>${inner}</a>`
        : `<button type="button" class="ms-row ${i.cls || ""}" data-v="${uiEsc(i.v)}"${i.on != null ? ` aria-pressed="${!!i.on}"` : ""}>${inner}</button>`;
    };
    sheetPick = pick;
    sheetEl.className = `m-sheet ${cls}`;
    sheetEl.innerHTML = `<div class="ms-in"><div class="ms-head"><div><h2 id="m-sheet-t">${uiEsc(title)}</h2>${sub ? `<p class="muted small">${uiEsc(sub)}</p>` : ""}</div>
      <button type="button" class="ghost icon-only" data-sheet-close aria-label="Fechar">${icon("x")}</button></div>
      <div class="ms-body">${items ? items.filter(Boolean).map(row).join("") : html}</div></div>`;
    if (!sheetEl.open) sheetEl.showModal();
    return sheetEl;
  }

  // ---------------------------------------------------------------- páginas
  const page = (location.pathname.split("/").pop() || "index.html").replace(/\.html$/, "") || "index";
  const NAMES = { index: BILI_OFF ? "Configurar" : "Fila", shorts: "Cortes", editor: "Editor de vídeo", stories: "Stories", ideias: "Ideias",
    stats: "Números", copiar: "Copiar", thumbs: "Thumb em chinês" };
  const CREATE = [
    { label: "Editor de vídeo", sub: "Montar um vídeo com os seus arquivos", icon: "film", href: "editor.html", p: "editor" },
    { label: "Stories", sub: "Gerar a imagem para divulgar", icon: "image", href: "stories.html", p: "stories" },
    { label: "Thumb em chinês", sub: "Traduzir o texto da thumb", icon: "translate", href: "thumbs.html", p: "thumbs", bili: true },
  ].filter((c) => !(BILI_OFF && c.bili));
  const TABS5 = [
    ["index", "Fila", "list", "./"], ["shorts", "Cortes", "cut", "shorts.html"], ["criar", "Criar", "plus", null],
    ["stats", "Números", "chart", "stats.html"], ["mais", "Mais", "dots", null],
  ].filter(([k]) => !(BILI_OFF && k === "index"));
  const tabOf = CREATE.some((c) => c.p === page) ? "criar" : ["ideias", "copiar"].includes(page) || (BILI_OFF && page === "index") ? "mais" : page;

  function openCreate() { sheet({ title: "Criar", items: CREATE.map((c) => ({ ...c, on: c.p === page })) }); }
  function openMore() {
    const runs = document.getElementById("link-actions")?.href;
    sheet({ title: "Mais", items: [
      { label: "Ideias", sub: "Posts para as redes sociais", icon: "bulb", href: "ideias.html", on: page === "ideias" },
      { label: "Copiar", sub: "Prefixos e títulos prontos", icon: "copy", href: "copiar.html", on: page === "copiar" },
      !BILI_OFF && { v: "push", label: "Avisos no celular", sub: "Quando um envio termina ou falha", icon: "bell" },
      page === "editor" && { label: "Apagar arquivos", icon: "trash", href: "editor.html#arquivos" },
      runs && { label: "Execuções", sub: "Abre no GitHub", icon: "external", href: runs, blank: true },
      { v: "cfg", label: "Configurar", sub: "Token e conexões", icon: "gear" },
      installable() && { v: "install", label: "Instalar como aplicativo", icon: "download" },
    ], pick: (v) => {
      if (v === "push") openPush();
      if (v === "install") {
        document.getElementById("btn-install").click();
        const help = document.getElementById("install-help"); // sem instalação automática: o passo a passo do navegador
        if (help && !help.classList.contains("hidden")) toast(help.textContent, { ms: 12000 });
      }
      if (v === "cfg") openConfig();
    } });
  }
  const installable = () => !matchMedia("(display-mode: standalone)").matches && !!document.getElementById("btn-install");
  function openConfig() {
    if (page === "index" && typeof showSettings === "function") showSettings(true);
    else go("./#configurar");
  }

  // ---------------------------------------------------------------- situação (ponto no topo)
  const ST_KEY = "vitrine.situacao";
  let status = null;
  try { status = JSON.parse(localStorage.getItem(ST_KEY) || "null"); } catch (_) { /* bloqueado */ }
  if (BILI_OFF && page !== "index") status = null; // a guardada é da Fila, que está pausada
  /** { level: ok|run|warn|bad, label, next, rows: [{ name, lvl, text }] }; as outras páginas mostram a última guardada. */
  function setStatus(s) {
    status = { ...s, at: Date.now() };
    try { localStorage.setItem(ST_KEY, JSON.stringify(status)); } catch (_) { /* cheio */ }
    paintStatus();
  }
  function paintStatus() {
    const b = document.getElementById("m-status");
    if (!b) return;
    const s = status || { level: "ok", label: "Situação" };
    // "Executando" guardado por outra página envelhece rápido
    const old = page !== "index" && s.level === "run" && Date.now() - s.at > 5 * 60000;
    const html = `<span class="m-dot" aria-hidden="true"></span><span>${uiEsc(old ? "Situação" : s.label)}</span>`;
    b.className = `m-status s-${old ? "ok" : s.level}`;
    if (b.dataset.html !== html) { b.innerHTML = html; b.dataset.html = html; }
  }
  function openStatus() {
    const s = status || {};
    const run = document.getElementById("btn-run"), runs = document.getElementById("link-actions")?.href;
    const busy = run?.getAttribute("aria-disabled") === "true";
    const label = run?.querySelector(".lbl")?.textContent.trim() || "Processar agora";
    const rows = (s.rows || []).map((r) => `<div class="hrow ${r.lvl}"><span class="hdot" aria-hidden="true"></span><div><b>${uiEsc(r.name)}</b><p class="muted small">${uiEsc(r.text)}</p></div></div>`).join("");
    sheet({ title: s.label || "Situação", sub: s.at ? `Conferido ${fmtAgo(new Date(s.at).toISOString())}` : "",
      html: `${s.next ? `<p class="ms-next">${icon("clock")}<span>${uiEsc(s.next)}</span></p>` : ""}
        ${rows ? `<div class="health">${rows}</div>` : `<p class="muted">Abra ${BILI_OFF ? "Configurar" : "a Fila"} para conferir as conexões.</p>`}
        <div class="ms-btns">
          ${run ? `<button type="button" class="primary" data-v="run"${busy ? " disabled" : ""}>${icon(page === "stats" ? "refresh" : "play")}${uiEsc(label)}</button>` : ""}
          ${runs ? `<a class="btn ghost" href="${uiEsc(runs)}" target="_blank" rel="noopener">${icon("external")}Ver execuções</a>` : ""}
          <button type="button" class="ghost" data-v="cfg">${icon("gear")}Configurar</button>
        </div>`,
      pick: (v) => {
        if (v === "cfg") openConfig();
        else if (page === "index" && typeof dispatchRun === "function") dispatchRun();
        else run?.click();
      } });
  }

  // ---------------------------------------------------------------- número no menu Cortes
  function setCuts(n) {
    if (n != null) { try { localStorage.setItem("vitrine.cortesRevisar", String(n)); } catch (_) { /* cheio */ } }
    else n = Number(localStorage.getItem("vitrine.cortesRevisar")) || 0;
    const b = document.querySelector('.m-tabs [data-tab="shorts"] .m-badge');
    if (!b) return;
    b.textContent = n > 99 ? "99+" : n || "";
    b.hidden = !n;
    b.setAttribute("aria-label", n ? `${n} cortes para revisar` : "");
  }

  // ---------------------------------------------------------------- montagem
  function build() {
    if (!on() || document.querySelector(".m-tabs")) return;
    const inner = document.querySelector(".topbar-inner");
    inner?.insertAdjacentHTML("afterbegin", `<p class="m-title">${NAMES[page] || "Vitrine"}</p><button type="button" id="m-status" class="m-status"></button>`);
    document.body.insertAdjacentHTML("beforeend", `<nav class="m-tabs" aria-label="Menu">${TABS5.map(([k, l, ic, href]) => {
      const cur = k === tabOf;
      const body = `<span class="m-pill">${icon(ic)}${k === "shorts" ? '<b class="m-badge" hidden></b>' : ""}</span><span>${l}</span>`;
      return href ? `<a href="${href}" data-tab="${k}"${cur ? ' aria-current="page"' : ""}>${body}</a>`
        : `<button type="button" data-tab="${k}" aria-haspopup="dialog"${cur ? ' aria-current="page"' : ""}>${body}</button>`;
    }).join("")}</nav>`);
    document.querySelector(".m-tabs").addEventListener("click", (e) => {
      const t = e.target.closest("[data-tab]");
      if (!t) return;
      if (t.dataset.tab === "criar") openCreate();
      else if (t.dataset.tab === "mais") openMore();
      else if (t.dataset.tab === page) { // já está na página: volta ao topo em vez de recarregar
        e.preventDefault();
        while (layers.length) layers.pop().close();
        sync();
        scrollTo({ top: 0, behavior: "smooth" });
      }
    });
    document.getElementById("m-status")?.addEventListener("click", openStatus);
    paintStatus();
    setCuts();
    // Textos longos de ajuda viram um "?" ao lado do título
    document.querySelectorAll("[data-help]").forEach((p) => {
      const h = p.dataset.helpAt ? document.querySelector(p.dataset.helpAt) : p.closest("section, .card, fieldset, details, .cat-picker, .ed-panel")?.querySelector("h2, h3, legend, label") || p.previousElementSibling;
      if (!h || h.querySelector(".m-q")) return;
      h.insertAdjacentHTML("beforeend", ` <button type="button" class="m-q" aria-label="Ajuda: ${uiEsc(p.dataset.help)}">?</button>`);
      h.querySelector(".m-q").onclick = (e) => { e.preventDefault(); e.stopPropagation(); sheet({ title: p.dataset.help, html: `<div class="ms-text">${p.innerHTML}</div>` }); };
    });
    document.querySelectorAll("details.m-opts").forEach((d) => { d.open = false; });
    document.querySelectorAll("[data-ph-m]").forEach((el) => { el.placeholder = el.dataset.phM; });
  }

  /** A barra do Android acompanha a cor do topo. */
  function themeColor() {
    const m = document.querySelector('meta[name="theme-color"]');
    if (!m) return;
    m.dataset.d ||= m.content;
    m.content = on() ? getComputedStyle(document.documentElement).getPropertyValue("--card").trim() || m.dataset.d : m.dataset.d;
  }

  // Teclado aberto: some o menu de baixo e o rodapé do editor, para sobrar tela para o texto
  function keyboard() {
    const vv = visualViewport;
    const typing = document.activeElement?.matches?.("textarea, input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file])");
    document.documentElement.classList.toggle("m-kb", on() && !!typing && (!vv || vv.height < screen.height * 0.72 || vv.height < innerHeight - 120));
  }
  visualViewport?.addEventListener("resize", keyboard);
  document.addEventListener("focusin", keyboard);
  document.addEventListener("focusout", () => setTimeout(keyboard, 50));

  // Aviso por cima da janela aberta (um <dialog> modal cobre e trava o resto da página)
  function toastHost() {
    const box = document.getElementById("toast");
    if (!box) return;
    const host = [...document.querySelectorAll("dialog[open]")].at(-1) || document.body;
    if (box.parentNode !== host) host.appendChild(box);
  }

  /** Texto do painel "Avisos no celular" (avisos.js). */
  function openPush() {
    const go = () => pushSheet();
    if (typeof pushSheet === "function") return go();
    const s = document.createElement("script");
    s.src = "avisos.js";
    s.onload = go;
    s.onerror = () => toast("Não consegui abrir os avisos sem internet.", true);
    document.head.appendChild(s);
  }

  document.documentElement.dataset.page = page;
  document.querySelectorAll("dialog").forEach(watchDialog);
  // O aviso volta para a página quando a janela em que ele estava fecha
  document.addEventListener("close", (e) => { if (e.target.contains?.(document.getElementById("toast"))) toastHost(); }, true);
  build();
  themeColor();
  if (depth()) sync(); // recarregou com uma janela aberta: descarta a entrada que sobrou
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", themeColor);
  mq.addEventListener("change", () => { build(); themeColor(); document.dispatchEvent(new Event("vitrine:tela")); });

  return { on, go, layer, sheet, closeSheet, setStatus, setCuts, toastHost, page };
})();
