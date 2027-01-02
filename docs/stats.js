"use strict";
// Página Números. Abre em "Meu canal" (canal.js: tudo que saiu no YouTube). Bilibili e Todas mostram os vídeos enviados pela fila.
// Os números vêm de stats/stats.json, gravado uma vez por dia pelo workflow estatisticas.yml.

const STATS_PATH = "stats/stats.json";
// Coleta de hora em hora (workflow views-hora.yml), numa branch própria para não encher a main de commits
const HOURLY = { path: "hourly.json", branch: "views-hora", workflow: "views-hora.yml" };
const CUTS_PATH = "shorts/jobs.json";
const WORKFLOW = "estatisticas.yml";
const BRANCH = "main";
const PF = {
  youtube: "YouTube", bilibili: "Bilibili", dailymotion: "Dailymotion", facebook: "Facebook",
};

const $ = (s) => document.querySelector(s);
const state = {
  repo: localStorage.getItem("yt2bili.repo") || "", token: localStorage.getItem("yt2bili.token") || "",
  data: null, sort: "views", // "views" = as da plataforma à mostra
  hourly: null, win: [0, 1, 12, 24].includes(Number(localStorage.getItem("vitrine.stats.win") ?? 24)) ? Number(localStorage.getItem("vitrine.stats.win") ?? 24) : 24,
  pf: "canal",
};
/** Filtro do topo: mostra só as views de uma plataforma, ou de todas. */
const shown = (p) => state.pf === "all" || p === state.pf;
const noPf = () => (state.pf === "all" ? "" : `${state.pf === "bilibili" ? "na" : "no"} ${PF[state.pf]}`);

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function b64decodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

const nf = new Intl.NumberFormat("pt-BR");
const num = (n) => (typeof n === "number" ? nf.format(n) : "–");

async function gh(path, opts = {}) {
  const res = await ghFetch(`https://api.github.com/repos/${state.repo}${path}`, {
    cache: "no-store", ...opts,
    headers: {
      Accept: "application/vnd.github+json", Authorization: `Bearer ${state.token}`, "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch (_) { /* sem corpo */ }
    const err = new Error(`GitHub ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

/** Ganho de visualizações nos últimos `days` dias, pelo histórico diário. */
function gain(hist, days = 7) {
  if (!hist || hist.length < 2) return null;
  const last = hist[hist.length - 1];
  const limit = new Date(last[0]);
  limit.setDate(limit.getDate() - days);
  const base = [...hist].reverse().find((h) => new Date(h[0]) <= limit) || hist[0];
  return base === last ? null : last[1] - base[1];
}

function pfRow(p, s, max, extra = "") {
  const pct = max ? Math.max(1, Math.round(100 * (s.views || 0) / max)) : 0;
  return `<div class="pf-row${s.stale ? " stale" : ""}">
      <span class="nm"><i style="background:var(--pf-${p})"></i>${esc(PF[p] || p)}</span>
      <span class="track" aria-hidden="true"><b style="width:${pct}%;background:var(--pf-${p})"></b></span>
      <span class="val">${num(s.views)}${extra}</span>
    </div>`;
}

function renderSummary(videos) {
  const tot = {}, g7 = {};
  for (const v of videos) {
    for (const [p, s] of Object.entries(v.now || {})) {
      if (!shown(p)) continue;
      tot[p] = (tot[p] || 0) + (s.views || 0);
      const g = gain(v.history?.[p]);
      if (g !== null) g7[p] = (g7[p] || 0) + g;
    }
  }
  const keys = Object.keys(PF).filter((p) => p in tot);
  const all = keys.reduce((a, p) => a + tot[p], 0);
  const allGain = Object.values(g7).reduce((a, b) => a + b, 0);
  const max = Math.max(0, ...keys.map((p) => tot[p]));
  const upd = state.data.updated_at;
  $("#summary").innerHTML = `
    <div class="sum-head">
      <div>
        <h2 id="sum-h">${state.pf === "all" ? "Visualizações somadas" : `Visualizações ${esc(noPf())}`}</h2>
        <div class="big-num">${num(all)}</div>
        <p class="muted small">${videos.length} vídeo${videos.length === 1 ? "" : "s"}${Object.keys(g7).length ? ` · ${allGain >= 0 ? "+" : ""}${num(allGain)} nos últimos 7 dias` : ""}</p>
      </div>
      <p class="muted small">Atualizado ${upd ? timeHtml(upd, fmtAgo(upd)) : "–"} · coleta automática todo dia às 06:17</p>
    </div>
    <div class="pf-rows">${keys.map((p) => pfRow(p, { views: tot[p] }, max,
      p in g7 ? `<small>${g7[p] >= 0 ? "+" : ""}${num(g7[p])} em 7 dias</small>` : "")).join("") ||
      `<p class="muted">Ainda sem números.</p>`}</div>`;
  $("#summary").classList.remove("hidden");
}

const fmtDur = (sec) => {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
};
const pctTxt = (v) => `${String(Math.round(v * 10) / 10).replace(".", ",")}%`;
const SRC_COLORS = { search: "#00aeec", tenma: "#fb7299", related_video: "#8b5cf6", space: "#2f9e44", dynamic: "#f59f00", other: "#adb5bd" };
const DEV_COLORS = { android: "#2f9e44", ios: "#18191c", pc: "#00aeec", h5: "#8b5cf6", out: "#adb5bd" };

/** Barra empilhada com legenda (origem das views ou aparelho). */
function stackHtml(obj, names, colors, label) {
  const ent = Object.entries(obj || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const tot = ent.reduce((a, [, v]) => a + v, 0);
  if (!tot) return "";
  const pc = (v) => (100 * v) / tot;
  return `<div class="stack-wrap"><p class="small"><b>${esc(label)}</b></p>
      <div class="stack" role="img" aria-label="${esc(label)}: ${ent.map(([k, v]) => `${esc(names[k] || k)} ${pctTxt(pc(v))}`).join(", ")}">
        ${ent.map(([k, v]) => `<i style="width:${pc(v).toFixed(2)}%;background:${colors[k] || "#adb5bd"}" title="${esc(names[k] || k)}"></i>`).join("")}</div>
      <div class="stack-key small">${ent.map(([k, v]) => `<span><i style="background:${colors[k] || "#adb5bd"}"></i>${esc(names[k] || k)} <b>${pctTxt(pc(v))}</b></span>`).join("")}</div></div>`;
}

/** De onde vêm as views na Bilibili (canal todo) e quanto dos vídeos assistem. */
function renderBili(videos) {
  const src = state.data.bili_sources;
  const withData = videos.filter((v) => v.bili_data);
  const box = $("#bili");
  if (!shown("bilibili") || (!src && !withData.length)) { box.classList.add("hidden"); return; }
  const comp = withData.map((v) => v.bili_data.completion).filter((x) => typeof x === "number");
  const avgComp = comp.length ? comp.reduce((a, b) => a + b, 0) / comp.length : null;
  const ex = withData.map((v) => [v.bili_data.exit_3s, v.bili_data.exit_3s_peers]).filter(([a]) => typeof a === "number");
  const fans = withData.reduce((a, v) => a + (v.bili_data.fan_plays || 0), 0);
  const guests = withData.reduce((a, v) => a + (v.bili_data.guest_plays || 0), 0);
  const tiles = [];
  if (avgComp !== null) tiles.push(`<div class="kpi"><b>${pctTxt(avgComp)}</b><span>assistem até o fim, em média</span></div>`);
  if (ex.length) {
    const a = ex.reduce((s, [x]) => s + x, 0) / ex.length;
    const peers = ex.filter(([, p]) => typeof p === "number");
    const pm = peers.length ? peers.reduce((s, [, p]) => s + p, 0) / peers.length : null;
    tiles.push(`<div class="kpi"><b>${pctTxt(a)}</b><span>saem nos 3 primeiros segundos${pm !== null ? ` (vídeos parecidos: ${pctTxt(pm)})` : ""}</span></div>`);
  }
  if (fans + guests) tiles.push(`<div class="kpi"><b>${pctTxt((100 * guests) / (fans + guests))}</b><span>das views vêm de quem não segue o canal</span></div>`);
  let hint = "";
  if (src?.sources) {
    const s = src.sources, tot = Object.values(s).reduce((a, b) => a + b, 0);
    const rec = tot ? (100 * ((s.tenma || 0) + (s.related_video || 0))) / tot : 0;
    const search = tot ? (100 * (s.search || 0)) / tot : 0;
    if (tot && rec < 25) hint = "Pouca coisa chega pela recomendação: a Bilibili ainda está testando o canal. Capa e começo do vídeo pesam mais que o título nessa fase.";
    else if (tot && search > 50) hint = "A maior parte chega pela busca: título e tags em chinês ajudam mais que tudo agora.";
  }
  if (!hint && avgComp !== null && avgComp < 15) hint = "Pouca gente chega ao fim: o problema parece ser segurar quem já abriu o vídeo, mais do que ser encontrado.";
  box.innerHTML = `
    <div class="row space wrap"><h2 id="bili-h">Na Bilibili</h2>
      <span class="muted small">Dados do Creator Center${src?.stale ? " (da última coleta que funcionou)" : ""}</span></div>
    ${tiles.length ? `<div class="kpis">${tiles.join("")}</div>` : ""}
    ${src ? stackHtml(src.sources, src.names || {}, SRC_COLORS, "De onde vêm as views (canal todo, últimos 30 dias)") : ""}
    ${src ? stackHtml(src.devices, src.names || {}, DEV_COLORS, "Em que aparelho assistem") : ""}
    ${hint ? `<p class="bili-hint small">${esc(hint)}</p>` : ""}
    <p class="muted small">A Bilibili só separa a origem das views para o canal todo, não por vídeo. Quanto cada vídeo é assistido aparece na lista abaixo.</p>`;
  box.classList.remove("hidden");
}

/** Linha "assistem X de Y" de um vídeo na Bilibili. */
function watchHtml(v) {
  const d = v.bili_data;
  if (!d) return "";
  const bits = [];
  if (typeof d.avg_watch === "number") {
    const share = v.duration ? Math.min(100, (100 * d.avg_watch) / v.duration) : null;
    bits.push(`assistem em média <b>${fmtDur(d.avg_watch)}</b>${v.duration ? ` de ${fmtDur(v.duration)}` : ""}`);
    if (share !== null) bits.push(`<span class="watch-bar" aria-hidden="true"><i style="width:${share.toFixed(1)}%"></i></span>`);
  }
  if (typeof d.completion === "number") bits.push(`${pctTxt(d.completion)} até o fim`);
  if (typeof d.exit_3s === "number") bits.push(`${pctTxt(d.exit_3s)} saem nos 3 primeiros segundos`);
  return bits.length ? `<p class="watch small"><i style="background:var(--pf-bilibili)"></i>${bits.join(" · ")}</p>` : "";
}

const ytUrl = (v) => v.now?.youtube?.url || (v.yt_id ? `https://www.youtube.com/watch?v=${v.yt_id}` : "");
const biliUrl = (v) => v.now?.bilibili?.url || (v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : "");

/** O que dá para fazer com o vídeo a partir dos números dele. O link copiado é o da plataforma à mostra. */
function vidActions(id, v) {
  const onYt = state.pf === "youtube" || !biliUrl(v), link = onYt ? ytUrl(v) : biliUrl(v);
  return `<div class="row wrap vid-acts">
      ${v.yt_id ? `<a class="btn ghost small" href="stories.html?url=${encodeURIComponent(ytUrl(v))}&modelo=novo">${icon("image")}Fazer story</a>
        <button type="button" class="ghost small" data-cuts="${esc(id)}">${icon("cut")}Procurar cortes</button>` : ""}
      ${link ? `<button type="button" class="ghost small" data-link="${esc(link)}">${icon("copy")}Copiar link ${onYt ? "do YouTube" : "da Bilibili"}</button>` : ""}
    </div>`;
}

/** Abre a análise de cortes do vídeo em Cortes; se ainda não existe, cria. */
async function openCuts(v, btn) {
  const url = ytUrl(v), key = (u) => String(u || "").match(/(?:v=|youtu\.be\/|\/(?:shorts|live|embed)\/)([\w-]{11})/)?.[1];
  btn.disabled = true;
  try {
    let job = null;
    for (let attempt = 0; !job; attempt++) {
      let data = { items: [] }, sha;
      try {
        const f = await gh(`/contents/${CUTS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
        data = JSON.parse(b64decodeUtf8(f.content));
        sha = f.sha;
      } catch (e) { if (e.status !== 404) throw e; }
      data.items ||= [];
      job = data.items.find((j) => (j.yt?.id || key(j.url)) === v.yt_id);
      if (job) break;
      const novo = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), url, status: "new",
        options: { count: 8, min: 20, max: 60 }, created_at: new Date().toISOString(), clips: [] };
      data.items.push(novo);
      try {
        await gh(`/contents/${CUTS_PATH}`, { method: "PUT", body: JSON.stringify({ message: "shorts: analisar vídeo", branch: BRANCH, ...(sha ? { sha } : {}),
          content: btoa(Array.from(new TextEncoder().encode(`${JSON.stringify(data, null, 2)}\n`), (b) => String.fromCharCode(b)).join("")) }) });
        job = novo;
      } catch (e) {
        if ((e.status !== 409 && e.status !== 422) || attempt >= 4) throw e;
        await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); // outra gravação passou na frente: lê de novo
      }
    }
    M.go(`shorts.html#job-${encodeURIComponent(job.id)}`);
  } catch (e) {
    btn.disabled = false;
    failToast(e, () => openCuts(v, btn), "Não deu para abrir os cortes");
  }
}

function videoHtml(id, v) {
  const keys = Object.keys(PF).filter((p) => v.now?.[p] && shown(p));
  const max = Math.max(0, ...keys.map((p) => v.now[p].views || 0));
  const total = keys.reduce((a, p) => a + (v.now[p].views || 0), 0);
  const thumb = v.yt_id ? `https://i.ytimg.com/vi/${encodeURIComponent(v.yt_id)}/mqdefault.jpg` : "";
  // Onde este vídeo rende mais, em proporção
  const best = keys.length > 1 ? keys.reduce((a, p) => ((v.now[p].views || 0) > (v.now[a].views || 0) ? p : a)) : null;
  return `<article class="vid" data-id="${esc(id)}">
      <div class="thumb">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ""}</div>
      <div>
        <h3 class="clamp">${esc(v.title)}</h3>
        <p class="sub"><span><b>${num(total)}</b> visualizações${state.pf === "all" ? "" : ` ${esc(noPf())}`}</span>${v.uploaded_at ? `<span>na Bilibili ${timeHtml(v.uploaded_at, fmtAgo(v.uploaded_at))}</span>` : ""}${best ? `<span>rende mais no ${esc(PF[best])}</span>` : ""}</p>
        <div class="pf-rows">${keys.map((p) => {
          const s = v.now[p];
          const bits = [s.likes != null ? `${num(s.likes)} curtidas` : "", s.comments != null ? `${num(s.comments)} coment.` : "",
            s.danmaku ? `${num(s.danmaku)} danmaku` : ""].filter(Boolean).join(" · ");
          const g = gain(v.history?.[p]);
          return pfRow(p, s, max, `${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener" aria-label="Abrir no ${esc(PF[p])}">${icon("external")}</a>` : ""}
            <small>${[g ? `+${num(g)} em 7 dias` : "", bits].filter(Boolean).join(" · ") || "&nbsp;"}</small>`);
        }).join("") || `<p class="muted small">Sem números ainda${state.pf === "all" ? "" : ` ${esc(noPf())}`}.</p>`}</div>
        ${shown("bilibili") ? watchHtml(v) : ""}
        ${vidActions(id, v)}
      </div>
    </article>`;
}

/** Quanto o vídeo cresceu em 7 dias, somando as plataformas à mostra. */
const weekGain = (v) => Object.keys(PF).filter(shown).reduce((a, p) => a + (gain(v.history?.[p]) || 0), 0);

// Celular: uma linha por vídeo, 30 por vez; tocar abre os detalhes num painel
const ROWS = 30;
// Tabela do computador: uma linha por vídeo, ordena por qualquer coluna; clicar no vídeo abre os números completos
const pfViews = (v, p) => v.now?.[p]?.views ?? null;
const totalViews = (v) => Object.entries(v.now || {}).reduce((a, [p, s]) => a + (shown(p) ? s.views || 0 : 0), 0);
/** Média de views por vídeo do canal nas plataformas à mostra. Vídeo com menos de NEW_DAYS dias ainda está começando e fica fora da conta. */
const NEW_DAYS = 3;
const isNew = (v) => !!v.uploaded_at && Date.now() - Date.parse(v.uploaded_at) < NEW_DAYS * 86400000;
const hasViews = (v) => Object.keys(v.now || {}).some((p) => shown(p) && typeof v.now[p].views === "number");
function setMean(videos) {
  const n = videos.filter((v) => hasViews(v) && !isNew(v)).map(totalViews);
  state.mean = n.length ? n.reduce((a, b) => a + b, 0) / n.length : 0;
}
/** Quantas vezes a média do canal este vídeo fez (null: novo demais ou sem números). */
const vsMean = (v) => (state.mean && hasViews(v) && !isNew(v) ? totalViews(v) / state.mean : null);
const timesTxt = (x) => String(x >= 10 ? Math.round(x) : Math.round(x * 10) / 10).replace(".", ",");
const meanTxt = (x) => (timesTxt(x) === "1" ? "na média" : `${timesTxt(x)} ${Math.round(x * 10) >= 20 ? "vezes" : "vez"} a média`);
const COLS = [
  ["title", "Vídeo", (v) => v.title || ""],
  ["youtube", "YouTube", (v) => pfViews(v, "youtube"), "youtube"],
  ["bilibili", "Bilibili", (v) => pfViews(v, "bilibili"), "bilibili"],
  ["views", "Total", totalViews, "all"],
  ["against", "Sua média", vsMean],
  ["growing", "7 dias", weekGain],
  ["watch", "Assistem", (v) => v.bili_data?.avg_watch ?? null, "bilibili"],
  ["finish", "Até o fim", (v) => v.bili_data?.completion ?? null, "bilibili"],
  ["recent", "Enviado", (v) => v.uploaded_at || null],
];
const colsNow = () => COLS.filter(([, , , p]) => !p || (p === "all" ? state.pf === "all" : shown(p)));
const cellTxt = (k, x) => (k === "against" && x != null ? `<span class="vs${x >= 1.5 ? " hi" : x < 0.5 ? " lo" : ""}">${meanTxt(x)}</span>` : x == null ? "–" : k === "growing" ? (x > 0 ? `+${num(x)}` : num(x)) : k === "watch" ? fmtDur(x) : k === "finish" ? pctTxt(x)
  : k === "recent" ? new Date(x).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", year: "2-digit" }) : num(x));

function sortEntries(entries) {
  const col = COLS.find(([k]) => k === state.sort) || COLS.find(([k]) => k === "views");
  const dir = state.asc ? 1 : -1;
  return entries.map((e) => [e, col[2](e[1])]).sort(([, a], [, b]) => {
    if (a == null || b == null) return (a == null) - (b == null); // sem número vai para o fim, nos dois sentidos
    return dir * (typeof a === "string" ? a.localeCompare(b, "pt-BR") : a - b);
  }).map(([e]) => e);
}
function filterEntries(entries) {
  const norm = (t) => String(t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const words = norm(state.q).split(/\s+/).filter(Boolean);
  return words.length ? entries.filter(([, v]) => { const t = norm(v.title); return words.every((w) => t.includes(w)); }) : entries;
}

function tableVideos(entries) {
  const cols = colsNow();
  state.rows ||= ROWS;
  const left = entries.length - state.rows;
  const by = state.sort === "views" && state.pf !== "all" ? state.pf : state.sort;
  const cur = cols.some(([k]) => k === by) ? by : "";
  return `<div class="vt-wrap"><table class="vt"><thead><tr>${cols.map(([k, label]) => `<th scope="col"${k === "title" ? "" : ' class="n"'} aria-sort="${cur === k ? (state.asc ? "ascending" : "descending") : "none"}"><button type="button" data-col="${k}">${label}${cur === k ? icon(state.asc ? "up2" : "down") : ""}</button></th>`).join("")}</tr></thead>
    <tbody>${entries.slice(0, state.rows).map(([id, v]) => {
      const open = state.openVid === id;
      const thumb = v.yt_id ? `https://i.ytimg.com/vi/${encodeURIComponent(v.yt_id)}/default.jpg` : "";
      return `<tr${open ? ' class="on"' : ""}>${cols.map(([k, , get]) => (k === "title"
        ? `<th scope="row"><button type="button" class="vt-v" data-row="${esc(id)}" aria-expanded="${open}">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ""}<span class="clamp">${esc(v.title)}</span></button></th>`
        : `<td class="n${k === "growing" && get(v) > 0 ? " up" : ""}">${cellTxt(k, get(v))}</td>`)).join("")}</tr>${open ? `<tr class="vt-open"><td colspan="${cols.length}">${videoHtml(id, v)}</td></tr>` : ""}`;
    }).join("")}</tbody></table></div>`
    + (left > 0 ? `<button type="button" class="ghost m-more" data-more>Mostrar mais ${Math.min(ROWS, left)} <span class="muted">(faltam ${left})</span></button>` : "");
}

/** Planilha (CSV com ";", que o Excel em português abre direto) com todos os vídeos, na ordem e com a busca da tela. */
function downloadCsv() {
  const rows = sortEntries(filterEntries(Object.entries(state.data?.videos || {})));
  const q = (x) => { let t = String(x ?? ""); if (/^[=+\-@]/.test(t)) t = `'${t}`; return `"${t.replace(/"/g, '""')}"`; };
  const head = ["Vídeo", "Views YouTube", "Views Bilibili", "Total", "Ganho em 7 dias", "Tempo médio assistido (s)", "Até o fim (%)", "Enviado em", "YouTube", "Bilibili"];
  const dec = (x, n = 1) => (x == null ? "" : String(Math.round(x * 10 ** n) / 10 ** n).replace(".", ","));
  const lines = rows.map(([, v]) => [q(v.title), pfViews(v, "youtube") ?? "", pfViews(v, "bilibili") ?? "", totalViews(v), weekGain(v), dec(v.bili_data?.avg_watch, 0),
    v.bili_data?.completion == null ? "" : dec(parseFloat(pctTxt(v.bili_data.completion).replace(",", "."))), q(v.uploaded_at ? new Date(v.uploaded_at).toLocaleDateString("pt-BR") : ""),
    q(v.now?.youtube?.url || (v.yt_id ? `https://www.youtube.com/watch?v=${v.yt_id}` : "")), q(v.now?.bilibili?.url || "")].join(";"));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([`\ufeff${[head.map(q).join(";"), ...lines].join("\r\n")}\r\n`], { type: "text/csv;charset=utf-8" }));
  a.download = `desempenho-${new Date().toLocaleDateString("sv-SE")}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  toast(`Planilha com ${rows.length} vídeos baixada.`);
}

function phoneVideos(entries) {
  const dot = (p) => `<i style="background:var(--pf-${p})"></i>`;
  const row = ([id, v]) => {
    const g = weekGain(v), vs = vsMean(v);
    const thumb = v.yt_id ? `https://i.ytimg.com/vi/${encodeURIComponent(v.yt_id)}/mqdefault.jpg` : "";
    return `<button type="button" class="m-vid" data-vid="${esc(id)}">
        <span class="thumb">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ""}</span>
        <span class="clamp">${esc(v.title)}</span>${icon("right")}
        <span class="mv-n">${["youtube", "bilibili"].filter((p) => shown(p) && v.now?.[p]).map((p) => `<span>${dot(p)}<span class="sr-only">${PF[p]} </span><b>${num(v.now[p].views)}</b></span>`).join("")}
          ${vs != null ? `<span class="vs${vs >= 1.5 ? " hi" : vs < 0.5 ? " lo" : ""}">${meanTxt(vs)}</span>` : ""}${g > 0 ? `<span class="up">+${num(g)} na semana</span>` : ""}</span></button>`;
  };
  state.rows ||= ROWS;
  const left = entries.length - state.rows;
  return entries.slice(0, state.rows).map(row).join("")
    + (left > 0 ? `<button type="button" class="ghost m-more" data-more>Mostrar mais ${Math.min(ROWS, left)} <span class="muted">(faltam ${left})</span></button>` : "");
}

// ------------------------------------------------------------------ ganhando views agora (1 h / 12 h / 24 h)
const PF_ALL = [["youtube", 0], ["bilibili", 1]];
const pfIdx = () => PF_ALL.filter(([p]) => shown(p));
const hhmm = (iso) => {
  const d = new Date(iso), t = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400000);
  return days === 0 ? t : days === 1 ? `ontem ${t}` : `${d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} ${t}`;
};
const spanTxt = (ms) => {
  const h = ms / 3600000;
  return h < 1.5 ? `${Math.max(1, Math.round(ms / 60000))} min` : `${Math.round(h)} h`;
};

/** Ganho de cada vídeo entre a coleta mais nova e a de `hours` horas atrás. */
function trendGains(hourly, hours) {
  const snaps = (hourly?.snaps || []).map((s) => ({ ...s, ms: Date.parse(s.t) })).sort((a, b) => a.ms - b.ms);
  if (snaps.length < 2) return { snaps, rows: [] };
  const last = snaps[snaps.length - 1];
  const target = last.ms - hours * 3600000 + 5 * 60000; // 5 min de folga para o atraso do GitHub
  const baseIdx = Math.max(0, snaps.findLastIndex((s) => s.ms <= target));
  const base = snaps[baseIdx];
  const partial = base.ms > target;
  const rows = [];
  for (const id of Object.keys(last.v || {})) {
    const g = {};
    for (const [p, k] of pfIdx()) {
      const end = last.v[id]?.[k];
      if (typeof end !== "number") continue;
      // Ponto de partida: a coleta-base ou, para vídeo novo, a primeira em que ele aparece depois dela
      const from = snaps.slice(baseIdx, -1).find((s) => typeof s.v?.[id]?.[k] === "number");
      if (from) g[p] = Math.max(0, end - from.v[id][k]);
    }
    const total = Object.values(g).reduce((a, b) => a + b, 0);
    if (total > 0) rows.push({ id, g, total });
  }
  rows.sort((a, b) => b.total - a.total);
  return { snaps, rows, base, last, partial };
}

/** Lista numerada de vídeos com barra colorida por plataforma (ganho recente ou total). */
function trendList(top, meta, vids, sign) {
  const max = top[0]?.total || 0;
  return `<ol class="trend-list">${top.map((r, i) => {
      const m = { ...meta[r.id], ...vids[r.id] };
      const thumb = m.yt_id ? `https://i.ytimg.com/vi/${encodeURIComponent(m.yt_id)}/mqdefault.jpg` : "";
      const pct = max ? Math.max(2, Math.round((100 * r.total) / max)) : 0;
      return `<li>
        <span class="pos">${i + 1}</span>
        <span class="tthumb">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ""}</span>
        <span class="tmain">
          <span class="ttitle clamp">${esc(m.title || r.id)}</span>
          <span class="tbar" aria-hidden="true">${pfIdx().map(([p]) => r.g[p] ? `<b style="width:${((pct * r.g[p]) / r.total).toFixed(1)}%;background:var(--pf-${p})"></b>` : "").join("")}</span>
          <span class="tpf small">${pfIdx().filter(([p]) => r.g[p] > 0).map(([p]) => `<span><i style="background:var(--pf-${p})"></i>${PF[p]} ${sign}${num(r.g[p])}</span>`).join("")}</span>
        </span>
        <span class="tgain">${sign}${num(r.total)}</span>
      </li>`;
    }).join("")}</ol>`;
}

/** "Desde o início": os vídeos com mais views no total, pelos números da coleta diária. */
function renderAllTime() {
  const body = $("#trend-body");
  const vids = state.data?.videos || {};
  const rows = [];
  for (const [id, v] of Object.entries(vids)) {
    const g = {};
    for (const [p] of pfIdx()) if (typeof v.now?.[p]?.views === "number") g[p] = v.now[p].views;
    const total = Object.values(g).reduce((a, b) => a + b, 0);
    if (total > 0) rows.push({ id, g, total });
  }
  rows.sort((a, b) => b.total - a.total);
  const total = rows.reduce((a, r) => a + r.total, 0);
  const top = rows.slice(0, 10);
  const upd = state.data?.updated_at;
  body.innerHTML = `
    <p class="trend-sum"><b>${num(total)}</b> views${state.pf === "all" ? "" : ` ${esc(noPf())}`} desde o início</p>
    ${state.pf === "all" ? `<p class="muted small trend-meta">${pfIdx().map(([p]) => `${PF[p]} ${num(rows.reduce((a, r) => a + (r.g[p] || 0), 0))}`).join(" · ")}</p>` : ""}
    ${top.length ? trendList(top, state.hourly?.meta || {}, vids, "") : `<p class="muted">Nenhum vídeo tem views ainda${state.pf === "all" ? "" : ` ${esc(noPf())}`}.</p>`}
    ${rows.length > top.length ? `<p class="muted small">Mostrando os 10 mais vistos de ${rows.length} vídeos.</p>` : ""}
    <p class="muted small">Números da coleta diária · atualizado ${upd ? timeHtml(upd, fmtAgo(upd)) : "–"}.</p>`;
}

function renderTrend() {
  const box = $("#trend");
  const h = state.hourly;
  document.querySelectorAll("[data-win]").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.win) === state.win)));
  $("#trend-h").textContent = state.win ? "Ganhando views agora" : "Mais vistos desde o início";
  if (!state.win) {
    if (!state.data) { box.classList.add("hidden"); return; }
    box.classList.remove("hidden");
    renderAllTime();
    return;
  }
  if (!h) { box.classList.add("hidden"); return; }
  box.classList.remove("hidden");
  const { snaps, rows, base, last, partial } = trendGains(h, state.win);
  const body = $("#trend-body");
  if (snaps.length < 2) {
    body.innerHTML = `<p class="muted">A coleta de hora em hora começou ${snaps[0] ? timeHtml(snaps[0].t, `às ${hhmm(snaps[0].t)}`) : "agora"}. Os primeiros números aparecem depois da próxima coleta, em cerca de 1 hora.</p>`;
    return;
  }
  const span = last.ms - base.ms;
  const total = rows.reduce((a, r) => a + r.total, 0);
  const byPf = Object.fromEntries(pfIdx().map(([p]) => [p, rows.reduce((a, r) => a + (r.g[p] || 0), 0)]));
  const meta = h.meta || {}, vids = state.data?.videos || {};
  const top = rows.slice(0, 10);
  const note = partial
    ? `<p class="trend-note small">Ainda juntando dados: a coleta de hora em hora começou ${timeHtml(snaps[0].t, `${/^\d/.test(hhmm(snaps[0].t)) ? "às " : ""}${hhmm(snaps[0].t)}`)}, então por enquanto o número cobre só as últimas ${spanTxt(span)}. As ${state.win} h completas ficam prontas ${timeHtml(new Date(snaps[0].ms + state.win * 3600000).toISOString(), fmtAhead(new Date(snaps[0].ms + state.win * 3600000).toISOString()))}.</p>`
    : "";
  body.innerHTML = `
    <p class="trend-sum"><b>${total ? "+" : ""}${num(total)}</b> views${state.pf === "all" ? "" : ` ${esc(noPf())}`} ${partial ? `nas últimas ${spanTxt(span)}` : `nas últimas ${state.win} h`}</p>
    <p class="muted small trend-meta">${state.pf === "all" ? `${pfIdx().map(([p]) => `${PF[p]} +${num(byPf[p])}`).join(" · ")} · ` : ""}de ${timeHtml(base.t, hhmm(base.t))} a ${timeHtml(last.t, hhmm(last.t))}</p>
    ${note}
    ${top.length ? trendList(top, meta, vids, "+") : `<p class="muted">Nenhum vídeo ganhou views nesse período.</p>`}
    ${rows.length > top.length ? `<p class="muted small">Mais ${rows.length - top.length} vídeo${rows.length - top.length === 1 ? "" : "s"} também ganharam views.</p>` : ""}
    <p class="muted small">Coleta automática de hora em hora · última ${timeHtml(last.t, fmtAgo(last.t))}. O GitHub às vezes atrasa ou pula uma coleta; o período mostrado acima é o real.</p>`;
}

async function loadHourly() {
  try {
    const f = await gh(`/contents/${HOURLY.path}?ref=${HOURLY.branch}&t=${Date.now()}`);
    state.hourly = JSON.parse(b64decodeUtf8(f.content));
    cachePut("desempenho-hora", state.hourly);
  } catch (e) {
    if (e.status !== 404) return;
    state.hourly = { snaps: [] }; // ainda não rodou: mostra o aviso de que a coleta vai começar
  }
  renderTrend();
}

function render() {
  $("#main").dataset.pf = state.pf; // em "Meu canal", o CSS esconde as seções da fila
  document.querySelectorAll("button[data-pf]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.pf === state.pf)));
  const d = state.data;
  if (!d) return;
  const entries = Object.entries(d.videos || {});
  setMean(entries.map(([, v]) => v));
  renderTrend();
  renderSummary(entries.map(([, v]) => v));
  renderBili(entries.map(([, v]) => v));
  const list = sortEntries(filterEntries(entries));
  const on = entries.filter(([, v]) => hasViews(v)).map(([, v]) => v), week = on.reduce((a, v) => a + weekGain(v), 0);
  $("#vid-sum").innerHTML = on.length ? `<b>${num(on.reduce((a, v) => a + totalViews(v), 0))}</b> views ${esc(noPf()) || "somadas"} em ${on.length} vídeo${on.length === 1 ? "" : "s"}${week > 0 ? ` · <span class="up">+${num(week)} em 7 dias</span>` : ""}${state.mean ? ` · média de <b>${num(Math.round(state.mean))}</b> por vídeo` : ""}` : "";
  document.querySelectorAll("[data-sort]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === state.sort)));
  $("#video-list").innerHTML = (list.length ? (M.on() ? phoneVideos(list) : tableVideos(list)) : "") ||
    `<p class="muted">${state.q ? `Nenhum vídeo com "${esc(state.q)}" no nome.` : "Nenhum vídeo enviado ainda."}</p>`;
  $("#videos").classList.remove("hidden");

  // Reels são do Facebook/Instagram: só aparecem com o filtro em "Todas"
  const reels = state.pf === "all" ? Object.entries(d.reels || {}) : [];
  $("#reels").classList.toggle("hidden", !reels.length);
  if (reels.length) {
    const max = Math.max(0, ...reels.map(([, r]) => r.now?.views || 0));
    $("#reel-list").innerHTML = `<div class="pf-rows">${reels.sort((a, b) => (b[1].now?.views || 0) - (a[1].now?.views || 0)).map(([, r]) => `
      <div class="pf-row${r.now?.stale ? " stale" : ""}">
        <span class="nm" title="${esc(r.video || "")}"><i style="background:var(--pf-reel)"></i>${esc(r.title || "Reel")}</span>
        <span class="track" aria-hidden="true"><b style="width:${max ? Math.max(1, Math.round(100 * (r.now?.views || 0) / max)) : 0}%;background:var(--pf-reel)"></b></span>
        <span class="val">${num(r.now?.views)}${r.now?.url ? ` <a href="${esc(r.now.url)}" target="_blank" rel="noopener" aria-label="Abrir o Reel">${icon("external")}</a>` : ""}</span>
      </div>`).join("")}</div>`;
  }
}

function renderEmpty() {
  $("#summary").innerHTML = `<div class="empty">
      <b>Ainda não há números</b>
      <p class="muted">A coleta roda todo dia às 06:17. Clique em Atualizar números para buscar agora; leva uns 2 minutos.</p>
      <button class="primary small" data-act="run">${icon("refresh")}Atualizar números</button></div>`;
  $("#summary").classList.remove("hidden");
  $("#videos").classList.add("hidden");
  $("#reels").classList.add("hidden");
  $("#bili").classList.add("hidden");
}

async function load() {
  try {
    const f = await gh(`/contents/${STATS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    state.data = JSON.parse(b64decodeUtf8(f.content));
    cachePut("desempenho", state.data);
    render();
  } catch (e) {
    if (e.status === 404) renderEmpty();
    else failToast(e, load);
  }
  CANAL.load();
  loadHourly();
  loadRuns();
}

async function loadRuns() {
  try {
    const data = await gh(`/actions/workflows/${WORKFLOW}/runs?per_page=1`);
    const r = (data.workflow_runs || [])[0];
    if (!r) { $("#runs").textContent = ""; return; }
    const label = r.status === "completed" ? (r.conclusion === "success" ? "ok" : "falhou") : "rodando agora";
    $("#runs").innerHTML = `Última coleta: <a href="${esc(r.html_url)}" target="_blank" rel="noopener">${timeHtml(r.created_at, fmtAgo(r.created_at))} · ${esc(label)}</a>`;
    if (r.status !== "completed") setTimeout(load, 20000);
  } catch (_) { /* sem permissão de Actions */ }
}

async function runNow() {
  try {
    await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
    toast("Buscando os números. A página atualiza sozinha em uns 2 minutos.");
    setTimeout(loadRuns, 5000);
  } catch (e) {
    if (e.status === 404) toast("O workflow de estatísticas ainda não existe neste repositório.", true); else failToast(e, runNow);
  }
}

function init() {
  if (!state.repo || !state.token) {
    $("#need-token").classList.remove("hidden");
    return;
  }
  $("#pf-filter").classList.remove("hidden");
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  $("#btn-run").onclick = runNow;
  document.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-act=run]")) runNow();
    if (ev.target.closest("[data-more]")) { state.rows += ROWS; render(); return; }
    const row = ev.target.closest(".m-vid[data-vid]");
    if (row && state.data?.videos?.[row.dataset.vid]) { M.sheet({ title: "Números do vídeo", html: videoHtml(row.dataset.vid, state.data.videos[row.dataset.vid]) }); return; }
    const w = ev.target.closest("[data-win]");
    if (w) {
      state.win = Number(w.dataset.win);
      localStorage.setItem("vitrine.stats.win", String(state.win));
      renderTrend();
    }
    const f = ev.target.closest("button[data-pf]");
    if (f) {
      state.pf = f.dataset.pf;
      if (PF[state.sort] || state.sort === "against") { state.sort = "views"; state.asc = false; }
      render();
      if (!state.data) renderTrend();
    }
    const col = ev.target.closest("[data-col]");
    if (col) {
      const k = col.dataset.col;
      state.asc = state.sort === k || (state.sort === "views" && k === state.pf) ? !state.asc : k === "title"; // números começam do maior; nomes, do A
      state.sort = k;
      render();
      document.querySelector(`[data-col="${k}"]`)?.focus();
    }
    const tr = ev.target.closest("[data-row]");
    if (tr) {
      const id = tr.dataset.row;
      state.openVid = state.openVid === id ? null : id;
      render();
      document.querySelector(`[data-row="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
    }
    if (ev.target.closest("#vid-csv")) downloadCsv();
    const cuts = ev.target.closest("[data-cuts]"), link = ev.target.closest("[data-link]");
    if (cuts) openCuts(state.data?.videos?.[cuts.dataset.cuts] || { yt_id: cuts.dataset.cuts }, cuts);
    if (link) copyText(link.dataset.link).then(() => toast("Link copiado."));
    const s = ev.target.closest("[data-sort]");
    if (s) {
      state.sort = s.dataset.sort;
      state.asc = false;
      state.rows = ROWS;
      render();
    }
  });
  let qt;
  $("#vid-q").addEventListener("input", (e) => { clearTimeout(qt); qt = setTimeout(() => { state.q = e.target.value.trim(); state.rows = ROWS; render(); }, 150); });
  // Volta de outra página: mostra os números da última visita na hora e atualiza em seguida
  CANAL.init();
  const cached = cacheGet("desempenho");
  state.hourly = cacheGet("desempenho-hora");
  if (cached) {
    state.data = cached;
    try { render(); } catch (_) { /* load() desenha de novo */ }
  }
  load();
  addEventListener("online", load);
  document.addEventListener("vitrine:tela", render);
}

init();
