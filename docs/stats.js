"use strict";
// Página Desempenho: visualizações de cada vídeo em cada plataforma.
// Os números vêm de stats/stats.json, gravado uma vez por dia pelo workflow estatisticas.yml.

const STATS_PATH = "stats/stats.json";
const WORKFLOW = "estatisticas.yml";
const BRANCH = "main";
const PF = {
  youtube: "YouTube", bilibili: "Bilibili", dailymotion: "Dailymotion", facebook: "Facebook",
};

const $ = (s) => document.querySelector(s);
const state = {
  repo: localStorage.getItem("yt2bili.repo") || "", token: localStorage.getItem("yt2bili.token") || "",
  data: null, sort: localStorage.getItem("vitrine.stats.sort") || "views",
};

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
  const res = await fetch(`https://api.github.com/repos/${state.repo}${path}`, {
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
        <h2 id="sum-h">Visualizações somadas</h2>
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

function videoHtml(id, v) {
  const keys = Object.keys(PF).filter((p) => v.now?.[p]);
  const max = Math.max(0, ...keys.map((p) => v.now[p].views || 0));
  const total = keys.reduce((a, p) => a + (v.now[p].views || 0), 0);
  const thumb = v.yt_id ? `https://i.ytimg.com/vi/${encodeURIComponent(v.yt_id)}/mqdefault.jpg` : "";
  // Onde este vídeo rende mais, em proporção
  const best = keys.length > 1 ? keys.reduce((a, p) => ((v.now[p].views || 0) > (v.now[a].views || 0) ? p : a)) : null;
  return `<article class="vid" data-id="${esc(id)}">
      <div class="thumb">${thumb ? `<img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : ""}</div>
      <div>
        <h3 class="clamp">${esc(v.title)}</h3>
        <p class="sub"><span><b>${num(total)}</b> visualizações</span>${v.uploaded_at ? `<span>na Bilibili ${timeHtml(v.uploaded_at, fmtAgo(v.uploaded_at))}</span>` : ""}${best ? `<span>rende mais no ${esc(PF[best])}</span>` : ""}</p>
        <div class="pf-rows">${keys.map((p) => {
          const s = v.now[p];
          const bits = [s.likes != null ? `${num(s.likes)} curtidas` : "", s.comments != null ? `${num(s.comments)} coment.` : "",
            s.danmaku ? `${num(s.danmaku)} danmaku` : ""].filter(Boolean).join(" · ");
          const g = gain(v.history?.[p]);
          return pfRow(p, s, max, `${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener" aria-label="Abrir no ${esc(PF[p])}">${icon("external")}</a>` : ""}
            <small>${[g ? `+${num(g)} em 7 dias` : "", bits].filter(Boolean).join(" · ") || "&nbsp;"}</small>`);
        }).join("") || `<p class="muted small">Sem números ainda.</p>`}</div>
      </div>
    </article>`;
}

function render() {
  const d = state.data;
  if (!d) return;
  const entries = Object.entries(d.videos || {});
  renderSummary(entries.map(([, v]) => v));
  const total = (v) => Object.values(v.now || {}).reduce((a, s) => a + (s.views || 0), 0);
  entries.sort(state.sort === "recent"
    ? (a, b) => String(b[1].uploaded_at || "").localeCompare(String(a[1].uploaded_at || ""))
    : (a, b) => total(b[1]) - total(a[1]));
  document.querySelectorAll("[data-sort]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sort === state.sort)));
  $("#video-list").innerHTML = entries.map(([id, v]) => videoHtml(id, v)).join("") ||
    `<p class="muted">Nenhum vídeo enviado ainda.</p>`;
  $("#videos").classList.remove("hidden");

  const reels = Object.entries(d.reels || {});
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
}

async function load() {
  try {
    const f = await gh(`/contents/${STATS_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    state.data = JSON.parse(b64decodeUtf8(f.content));
    cachePut("desempenho", state.data);
    render();
  } catch (e) {
    if (e.status === 404) renderEmpty();
    else toast(e.message, true);
  }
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
    toast(e.status === 404 ? "O workflow de estatísticas ainda não existe neste repositório." : e.message, true);
  }
}

function init() {
  if (!state.repo || !state.token) {
    $("#need-token").classList.remove("hidden");
    return;
  }
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  $("#btn-run").onclick = runNow;
  document.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-act=run]")) runNow();
    const s = ev.target.closest("[data-sort]");
    if (s) {
      state.sort = s.dataset.sort;
      localStorage.setItem("vitrine.stats.sort", state.sort);
      render();
    }
  });
  // Volta de outra página: mostra os números da última visita na hora e atualiza em seguida
  const cached = cacheGet("desempenho");
  if (cached) {
    state.data = cached;
    try { render(); } catch (_) { /* load() desenha de novo */ }
  }
  load();
}

init();
