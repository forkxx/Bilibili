"use strict";
// Números > Meu canal: vídeos, lives e Shorts do YouTube, antigos que voltaram a crescer e quem puxa views.
// Lê canal.json da branch "canal", gravado todo dia por worker/canal.py. Usa esc, num, gh, state e openCuts de stats.js.

const CANAL = (() => {
  const FILE = { path: "canal.json", branch: "canal" };
  const ROWS_N = 12;
  const KINDS = { v: ["video", "Vídeo", "Vídeos"], l: ["live", "Live", "Lives"], s: ["short", "Short", "Shorts"] };
  const RANKS = { players: "Jogadores", events: "Torneios", races: "Raças", forms: "Formato do título" };
  const ui = { kind: "", sort: "recent", rows: ROWS_N, rank: "players", span: "12m", rankRows: 10, data: null, missing: false };
  const el = (id) => document.getElementById(id);
  const plus = (n) => `${n > 0 ? "+" : ""}${num(n)}`;
  const about = (r, n = r.v) => `${r.a && n >= 1000 ? `<span title="O YouTube arredonda este número">≈ ${num(n)}</span>` : num(n)}`;
  const thumb = (r) => `https://i.ytimg.com/vi/${encodeURIComponent(r.id)}/mqdefault.jpg`;
  const link = (r) => (r.k === "s" ? `https://www.youtube.com/shorts/${r.id}` : `https://www.youtube.com/watch?v=${r.id}`);
  const seg = (name, list, cur, label) => `<div class="seg" role="group" aria-label="${label}">${list.map(([v, l]) =>
    `<button type="button" data-cn="${name}" data-v="${v}" aria-pressed="${v === cur}">${l}</button>`).join("")}</div>`;
  const img = (r) => `<span class="cn-th"><img src="${esc(thumb(r))}" alt="" loading="lazy" onerror="this.style.visibility='hidden'"></span>`;
  /** Quantas vezes o típico do mesmo tipo de vídeo. */
  const times = (r) => { const med = ui.data.types[KINDS[r.k][0]]?.med; return med ? r.v / med : null; };
  /** Título sem "WARCRAFT 3 REFORGED: " na frente, para os nomes caberem no celular. */
  const short = (t) => t.replace(/^[A-ZÀ-Ý0-9][A-ZÀ-Ý0-9 :.'-]{2,38}:\s+(?=\S)/, "");
  const fresh = (r) => Date.now() - Date.parse(r.p) < 36 * 3600000;

  const acts = (r) => `<div class="row wrap cn-acts">
      <a class="btn ghost small" href="${esc(link(r))}" target="_blank" rel="noopener">${icon("external")}Abrir no YouTube</a>
      ${r.k === "s" ? "" : `<button type="button" class="ghost small" data-cuts="${esc(r.id)}">${icon("cut")}Procurar cortes</button>`}
      <a class="btn ghost small" href="stories.html?url=${encodeURIComponent(link(r))}&modelo=novo">${icon("image")}Fazer story</a></div>`;

  function head() {
    const d = ui.data, c = d.channel;
    const big = c.gain1 != null ? [plus(c.gain1), "views desde ontem"] : [num(c.views), "views no canal"];
    const sub = [c.gain7 != null ? `${plus(c.gain7)} em 7 dias` : "", c.gain1 != null ? `${num(c.views)} desde o início` : "", `${num(c.count)} publicações`];
    el("cn-head").innerHTML = `
      <div class="sum-head"><div><h2 id="cn-h">Seu canal no YouTube</h2>
          <p class="cn-big"><b class="big-num">${big[0]}</b> ${big[1]}</p>
          <p class="muted small">${sub.filter(Boolean).join(" · ")}</p></div>
        <p class="muted small">Atualizado ${timeHtml(d.updated_at, fmtAgo(d.updated_at))}, todo dia às 06:17</p></div>
      <div class="kpis cn-kpis">${Object.values(KINDS).map(([k, one]) => `<div class="kpi"><span>${one} ${k === "video" ? "típico" : k === "live" ? "típica" : "típico"}</span><b>${num(d.types[k]?.med)}</b><span>views · ${num(d.types[k]?.n)} no canal</span></div>`).join("")}</div>
      ${d.days < 1 ? `<p class="trend-note small">Hoje foi a primeira leitura do canal inteiro. A partir de amanhã aparece aqui o que mudou de um dia para o outro.</p>` : ""}`;
  }

  function row(r) {
    const t = times(r), up = r.g1 != null ? r.g1 : null;
    const gain = ui.sort === "growing" ? `<small class="up">${plus(r.g1 ?? r.g7)} ${r.g1 != null ? "desde ontem" : "em 7 dias"}</small>`
      : up > 0 ? `<small class="up">${plus(up)} desde ontem</small>` : fresh(r) ? `<small>novo</small>` : "";
    const note = t == null || fresh(r) ? "" : `<span class="vs${t >= 1.5 ? " hi" : t < 0.5 ? " lo" : ""}">${t >= 1.05 || t <= 0.95 ? `${String(Math.round(t * 10) / 10).replace(".", ",")}x o típico` : "na média"}</span>`;
    return `<details class="cn-row"><summary>${img(r)}<span class="cn-t"><b class="clamp" title="${esc(r.t)}">${esc(short(r.t))}</b>
        <small class="muted">${KINDS[r.k][1]}${r.p ? ` · ${timeHtml(r.p, fmtAgo(r.p))}` : ""} ${note}</small></span>
        <span class="cn-v"><b>${about(r)}</b>${gain}</span></summary>${acts(r)}</details>`;
  }

  function list() {
    const d = ui.data;
    let rows = d.videos.filter((r) => !ui.kind || r.k === ui.kind);
    if (ui.sort === "views") rows = [...rows].sort((a, b) => b.v - a.v);
    if (ui.sort === "growing") {
      const day = rows.some((r) => r.g1 > 0), g = (r) => (day ? r.g1 : r.g7) || 0;
      rows = rows.filter((r) => g(r) > 0).sort((a, b) => g(b) - g(a));
    }
    // A lista traz os mais novos, os mais vistos e os que mais crescem de cada tipo; em "Recentes", só os mais novos em sequência
    if (ui.sort === "recent") { const seen = {}; rows = rows.filter((r) => (seen[r.k] = (seen[r.k] || 0) + 1) <= 40); }
    const left = rows.length - ui.rows;
    el("cn-list").innerHTML = `<div class="row space wrap"><h2 id="cn-list-h">${{ recent: "Últimos envios", growing: "Ganhando mais views", views: "Mais vistos" }[ui.sort]}</h2>
        ${seg("sort", [["recent", "Recentes"], ["growing", "Crescendo"], ["views", "Mais vistos"]], ui.sort, "Ordem")}</div>
      ${seg("kind", [["", "Tudo"], ...Object.entries(KINDS).map(([k, x]) => [k, x[2]])], ui.kind, "Tipo")}
      <div class="cn-rows">${rows.slice(0, ui.rows).map(row).join("") || `<p class="muted">${ui.sort === "growing" && d.days >= 1 ? "Nenhum ganhou views que dê para medir." : ui.sort === "growing" ? "Ainda não dá para comparar. Amanhã, depois da próxima leitura, aparece quem cresceu." : "Nada por aqui."}</p>`}</div>
      ${left > 0 ? `<button type="button" class="ghost small cn-more" data-cn="more">Mostrar mais ${Math.min(ROWS_N, left)}</button>` : ""}`;
  }

  function woke() {
    const d = ui.data, w = d.woke;
    el("acordaram").innerHTML = `<h2 id="cn-woke-h">Antigos que voltaram a crescer</h2>
      <p class="muted small">Vídeos de mais de um mês que ganharam bem mais views do que vinham ganhando. É a hora de fazer um Short ou uma continuação.</p>
      ${w.length ? `<div class="cn-rows">${w.map((r) => `<article class="cn-woke">${img(r)}<div class="cn-t"><b class="clamp" title="${esc(r.t)}">${esc(short(r.t))}</b>
          <small class="muted">${about(r)} views · publicado ${timeHtml(r.p, fmtAgo(r.p))}</small></div>
          <span class="cn-v"><b class="up">${r.a ? "≈ " : ""}${plus(r.g)}</b><small>em ${r.days} dias${r.usual ? `, antes ${num(r.usual)}` : ""}</small></span>${acts(r)}</article>`).join("")}</div>`
      : `<p>${d.days < 7 ? "Nenhum por enquanto. A comparação fica completa quando houver uma semana de leituras." : "Nenhum esta semana."}</p>`}`;
  }

  function rank() {
    const d = ui.data.rank[ui.span], forms = ui.rank === "forms", rows = d[ui.rank] || [];
    const max = Math.max(1, d.typical, ...rows.map((r) => r.med)), pc = (n) => Math.max(1, Math.round((100 * n) / max));
    const item = (r) => {
      const few = r.n < 5, cmp = forms ? r.other : d.typical;
      const line = `<span class="cn-nm">${esc(r.name)}<small class="muted">${num(r.n)} vídeo${r.n === 1 ? "" : "s"}${few ? ", ainda poucos" : ""}</small></span>
        <span class="cn-bar" aria-hidden="true"><b style="width:${pc(r.med)}%" class="${r.med >= cmp ? "" : "lo"}"></b><i style="left:${pc(cmp)}%"></i></span>
        <span class="cn-v"><b>${num(r.med)}</b>${forms ? `<small>sem isso, ${num(r.other)}</small>` : ""}</span>`;
      return r.top ? `<details class="cn-rk${few ? " few" : ""}"><summary>${line}</summary><ol class="cn-top">${r.top.map(([id, t, v]) =>
        `<li><a href="https://www.youtube.com/watch?v=${encodeURIComponent(id)}" target="_blank" rel="noopener">${esc(short(t))}</a> <span class="muted">${num(v)}</span></li>`).join("")}</ol></details>`
        : `<div class="cn-rk${few ? " few" : ""}">${line}</div>`;
    };
    const left = rows.length - ui.rankRows;
    el("cn-rank").innerHTML = `<div class="row space wrap"><h2 id="cn-rank-h">Quem puxa views</h2>
        ${seg("span", [["12m", "Último ano"], ["all", "Desde o início"]], ui.span, "Período")}</div>
      ${seg("rank", Object.entries(RANKS), ui.rank, "Comparar por")}
      <p class="muted small">Views do vídeo do meio de cada grupo, tiradas dos títulos de ${num(d.n)} vídeos (sem lives e Shorts). ${forms
    ? "O traço marca os vídeos sem aquela característica." : `O traço marca o típico do canal: ${num(d.typical)}.`}${ui.rank === "races" ? " Só Warcraft 3." : ""}</p>
      <div class="cn-rks">${rows.slice(0, ui.rankRows).map(item).join("") || `<p class="muted">Ainda não há vídeos suficientes.</p>`}</div>
      ${left > 0 ? `<button type="button" class="ghost small cn-more" data-cn="rankmore">Mostrar mais ${Math.min(10, left)}</button>` : ""}`;
  }

  function render() {
    const box = el("canal");
    box.classList.remove("hidden");
    if (!ui.data) {
      box.classList.toggle("cn-empty", true);
      el("cn-head").innerHTML = ui.missing ? `<div class="empty"><b>Ainda não li o canal</b><p class="muted">A leitura roda todo dia às 06:17. Você também pode buscar agora; leva uns 3 minutos.</p>
        <button class="primary small" data-act="run">${icon("refresh")}Atualizar números</button></div>` : `<p class="muted">Carregando…</p>`;
      return;
    }
    box.classList.remove("cn-empty");
    head(); list(); woke(); rank();
  }

  async function load() {
    try {
      const f = await gh(`/contents/${FILE.path}?ref=${FILE.branch}&t=${Date.now()}`);
      const d = JSON.parse(b64decodeUtf8(f.content));
      if (d.updated_at === ui.data?.updated_at) return; // igual ao que está na tela: não fecha o que você abriu
      ui.data = d;
      cachePut("canal", d);
    } catch (e) {
      if (e.status !== 404) { if (!ui.data) { ui.missing = true; render(); } return; }
      ui.missing = true;
    }
    render();
    jump();
  }

  /** Veio do aviso no celular: vai direto para os que voltaram a crescer. */
  let jumped = false;
  function jump() {
    if (jumped || location.hash !== "#acordaram" || !ui.data) return;
    jumped = true;
    el("acordaram").scrollIntoView({ block: "start" });
  }

  function init() {
    ui.data = cacheGet("canal");
    try { render(); jump(); } catch (_) { ui.data = null; render(); /* cópia antiga com outro formato: load() desenha de novo */ }
    el("canal").addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-cn]");
      if (!b) return;
      const k = b.dataset.cn, v = b.dataset.v;
      if (k === "more") { ui.rows += ROWS_N; list(); return; }
      if (k === "rankmore") { ui.rankRows += 10; rank(); return; }
      ui[k] = v;
      if (k === "kind" || k === "sort") { ui.rows = ROWS_N; list(); } else { ui.rankRows = 10; rank(); }
      el("canal").querySelector(`[data-cn="${k}"][data-v="${v}"]`)?.focus({ preventScroll: true });
    });
  }

  return { init, load, render };
})();
