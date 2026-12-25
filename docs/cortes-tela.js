"use strict";
// Telas dos Cortes: nomes das lives, abas por situação, busca pela fala, corte novo por um momento da live, edição em abas,
// corte pronto, fila de geração e as mudanças ainda não gravadas (que ficam neste aparelho).
// Usa as funções e o estado de shorts.js (carregado depois).

// ------------------------------------------------------------------ nome e data da live
const SMALL_WORDS = ["a", "o", "as", "os", "e", "de", "da", "do", "das", "dos", "na", "no", "nas", "nos", "em", "com", "vs", "x", "by", "para", "pra"];
/** "GOKU VS NERVKEKS - by @fulano | Se inscreva no !youtube" vira "Goku vs Nervkeks". */
function liveName(job) {
  const raw = job.yt?.title || job.url || "";
  const parts = raw.split("|").map((s) => s.trim()).filter(Boolean);
  let s = parts.filter((p, i) => !i || !/inscrev|youtube|live|siga|![a-z]/i.test(p)).join(" | ");
  s = s.replace(/[\s-]*\bby\s+@\S+/gi, "").replace(/[\s\-–|]+$/, "").trim() || raw;
  const letters = s.replace(/[^\p{L}]/gu, "");
  if (letters.length < 6 || letters.replace(/[^\p{Lu}]/gu, "").length / letters.length < 0.7) return s;
  return s.split(" ").map((w, i) => (/\d/.test(w) ? w : i && SMALL_WORDS.includes(w.toLowerCase()) ? w.toLowerCase() : w.charAt(0) + w.slice(1).toLowerCase())).join(" ");
}

/** "sáb, 20/12 · 6 h 52" */
function liveWhen(job) {
  const at = job.vod_created_at || job.created_at, d = at && new Date(at);
  const day = d && !Number.isNaN(+d) ? `${d.toLocaleDateString("pt-BR", { weekday: "short" }).replace(".", "")}, ${d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })}` : "";
  const min = Math.round((job.yt?.duration || 0) / 60);
  const long = !min ? "" : min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")}` : `${min} min`;
  return [day, long].filter(Boolean).join(" · ");
}
const clipName = (c) => (c.title && !/^Corte manual/.test(c.title) ? c.title : c.manual ? `Corte de ${fmtT(c.start)}` : (c.reasons || [])[0] || `Corte de ${fmtT(c.start)}`);

// ------------------------------------------------------------------ abas por situação
const CUT_TABS = [["review", "Revisar"], ["saved", "Salvos"], ["approved", "Prontos"], ["rejected", "Descartados"]];
/** Descartados de todas as lives, da mais nova para a mais antiga. */
const rejectedClips = () => [...state.data.items].reverse().flatMap((j) => (j.clips || []).filter((c) => c.status === "rejected").map((c) => [j, c]));
const curTab = () => { const v = M.on() ? pv.view : state.sel; return ["saved", "approved", "rejected"].includes(v) ? v : "review"; };

function tabsHtml() {
  const n = { review: state.data.items.filter(onAir).reduce((s, j) => s + (j.clips || []).filter(isWaiting).length, 0),
    saved: savedClips().length, approved: approvedClips().length, rejected: rejectedClips().length };
  const cur = curTab();
  return CUT_TABS.map(([k, l]) => `<button type="button" data-tab="${k}" aria-pressed="${cur === k}">${l} <b>${n[k]}</b></button>`).join("");
}
function openTab(k) {
  if (M.on()) { if (k === "review") closeView(); else openView(k); return; }
  selectJob(k === "review" ? null : k);
}

/** Linha de um descartado, com Restaurar. */
function rejectedHtml(list) {
  if (!list.length) return `<p class="muted">Nenhum corte descartado.</p>`;
  const max = state.moreRejected || 40;
  return `<ul class="rej">${list.slice(0, max).map(([j, c]) => `<li data-job="${esc(j.id)}" data-clip="${esc(c.id)}">
      <button type="button" class="rej-o" data-open="${esc(c.id)}"><b class="clamp">${esc(clipName(c))}</b>
        <small class="muted">${esc(liveName(j))} · ${esc(liveWhen(j).split(" · ")[0])} · ${Math.round(c.end - c.start)} s${onAir(j) ? "" : " · VOD já saiu do ar"}</small></button>
      <button type="button" class="ghost small" data-act="restore">Restaurar</button></li>`).join("")}</ul>
    ${list.length > max ? `<button type="button" class="ghost small" data-act="more-rejected">Mostrar mais ${Math.min(40, list.length - max)}</button>` : ""}`;
}

// ------------------------------------------------------------------ mudanças ainda não gravadas
const DRAFTS = "vitrine.cortesEdicoes";
/** As mudanças ficam neste aparelho até você salvar ou desfazer: sair da página não apaga nada. */
function keepDrafts() {
  const has = Object.keys(state.edits).length || Object.keys(state.camEdits).length;
  try { if (has) localStorage.setItem(DRAFTS, JSON.stringify({ edits: state.edits, cams: state.camEdits })); else localStorage.removeItem(DRAFTS); } catch (_) { /* cheio ou bloqueado */ }
}
function readDrafts() {
  try { const d = JSON.parse(localStorage.getItem(DRAFTS) || "{}"); state.edits = d.edits || {}; state.camEdits = d.cams || {}; } catch (_) { /* começa sem nada */ }
}
/** Tira das mudanças o que já está gravado e os cortes que não existem mais. */
function pruneDrafts() {
  for (const [k, e] of Object.entries(state.edits)) {
    const clip = findClip(state.data, ...k.split("/"))[1];
    if (clip) for (const f of Object.keys(e)) if (JSON.stringify(e[f]) === JSON.stringify(clip[f])) delete e[f];
    if (!clip || !Object.keys(e).length) delete state.edits[k];
  }
  for (const id of Object.keys(state.camEdits)) if (!state.data.items.some((j) => j.id === id)) delete state.camEdits[id];
}
const isDirty = (job, c) => !!state.edits[clipKey(job.id, c.id)] || (c.layout === "cam" && !!state.camEdits[job.id]);

function draftsHtml() {
  const n = Object.keys(state.edits).length, cams = Object.keys(state.camEdits).length;
  if (!n && !cams) return "";
  const what = [n && `${n} ${n === 1 ? "corte" : "cortes"} com mudanças`, cams && `${cams} ${cams === 1 ? "câmera marcada" : "câmeras marcadas"}`].filter(Boolean).join(" e ");
  return `<div class="drafts"><p><b>${what}</b><br><span class="muted small">Guardado neste aparelho, ainda não gravado.</span></p>
      <div class="row"><button type="button" class="ghost small" data-act="drafts-undo">Desfazer</button><button type="button" class="primary small" data-act="drafts-save">Salvar</button></div></div>`;
}
async function saveDrafts() {
  const edits = structuredClone(state.edits), cams = structuredClone(state.camEdits);
  for (const k of Object.keys(edits)) {
    const [j, c] = findClip(state.data, ...k.split("/")), bad = c && validateEdits(j, c);
    if (bad) { toast(`Corte de ${fmtT(view(j, c).start)}: ${bad} Nada foi salvo.`, true); return; }
  }
  const phrases = Object.fromEntries(Object.entries(edits).filter(([, e]) => e.sub_edits).map(([k]) => { const [j, c] = findClip(state.data, ...k.split("/")); return [k, (j && phrasesOf(j, view(j, c))) || []]; }));
  try {
    await mutate((d) => {
      for (const [k, e] of Object.entries(edits)) {
        const cur = findClip(d, ...k.split("/"))[1];
        if (!cur || cur.status === "rendering") continue;
        if (e.sub_edits) learnNames(d, e.sub_edits, phrases[k]);
        Object.assign(cur, e);
      }
      for (const [id, cam] of Object.entries(cams)) { const j = d.items.find((x) => x.id === id); if (j) Object.assign(j, { cam, cam_source: "manual", cam_ok: true, cam_status: "done" }); }
    }, "shorts: salvar mudanças");
    for (const id of Object.keys(cams)) delete state.camEdits[id];
    pruneDrafts();
    render();
    toast(Object.keys(state.edits).length ? "Salvo, menos o corte que está sendo gerado agora." : "Mudanças salvas.");
  } catch (e) { saveFailed(e, saveDrafts); }
}
function undoDrafts() {
  const was = { edits: state.edits, cams: state.camEdits };
  state.edits = {};
  state.camEdits = {};
  render();
  toast("Mudanças desfeitas.", { action: { label: "Voltar atrás", fn: () => { state.edits = { ...was.edits, ...state.edits }; state.camEdits = { ...was.cams, ...state.camEdits }; render(); } } });
}
/** Aviso de que nada foi gravado, com o motivo e um botão para repetir. */
function saveFailed(e, again) {
  const why = e.status ? friendlyError(e.message).title : e.message;
  toast(`Não gravei. ${String(why).replace(/\.?$/, ".")}`, { error: true, ms: 15000, action: { label: "Tentar de novo", fn: again } });
}

// ------------------------------------------------------------------ busca pela fala
const plain = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

function findSpeech(q) {
  const out = [];
  let loading = 0;
  for (const job of [...state.data.items].reverse()) {
    if (!job.transcript) continue;
    const t = loadSpeech(job);
    if (t === "loading") loading++;
    if (!t || typeof t === "string") continue;
    for (const [s0, , text, words] of t.segments || []) {
      const at = plain(text).indexOf(q);
      if (at < 0) continue;
      const w = (words || []).find((x) => plain(x[2]).includes(q.split(" ")[0]));
      out.push({ job, t: w ? w[0] : s0, text, at });
    }
  }
  return { out, loading };
}

function renderSearch() {
  const raw = $("#cut-q").value.trim(), q = plain(raw).replace(/\s+/g, " "), on = q.length >= 3;
  $("#cut-r").classList.toggle("hidden", !on);
  $("#jobs").classList.toggle("hidden", on);
  $("#cut-tabs").classList.toggle("hidden", on);
  if (!on) return;
  const { out, loading } = findSpeech(q);
  const row = ({ job, t, text, at }) => {
    const a = Math.max(0, at - 50), b = Math.min(text.length, at + q.length + 60);
    const said = `${a ? "…" : ""}${esc(text.slice(a, at))}<mark>${esc(text.slice(at, at + q.length))}</mark>${esc(text.slice(at + q.length, b))}${b < text.length ? "…" : ""}`;
    const clip = (job.clips || []).find((c) => c.status !== "rejected" && t >= c.start - 1 && t <= c.end + 1);
    const [label, cls, ic] = clip ? clipStatus(clip) : [];
    return `<li data-job="${esc(job.id)}"><p>“${said}”<br><small class="muted">${esc(liveName(job))} · ${esc(liveWhen(job).split(" · ")[0])} · ${fmtT(Math.floor(t))}</small></p>
      ${clip ? `<span class="sr-st">${badgeHtml(label, cls, ic)}<button type="button" class="ghost small" data-goclip="${esc(clip.id)}">Abrir corte</button></span>`
        : onAir(job) ? `<button type="button" class="ghost small" data-listen="${t}">${icon("play")}Ouvir</button>` : `<small class="muted">VOD já saiu do ar</small>`}</li>`;
  };
  $("#cut-r").innerHTML = `<p class="muted small" role="status">${loading ? `Lendo as falas de ${loading} ${loading === 1 ? "live" : "lives"}…` : out.length ? `${out.length} ${out.length === 1 ? "momento" : "momentos"}${out.length > 40 ? ", mostrando 40" : ""}` : `Nenhuma fala com “${esc(raw)}”. A transcrição pode ter escrito diferente.`}</p>
    <ul class="found">${out.slice(0, 40).map(row).join("")}</ul>`;
}

// ------------------------------------------------------------------ ouvir um momento e criar o corte
let heard = null; // { id do vídeo, t }
function openListen(jobId, t) {
  const job = state.data.items.find((j) => j.id === jobId);
  if (!job) return;
  if (!onAir(job)) { toast("O VOD já saiu da Twitch: não dá para criar cortes novos desta live.", true); return; }
  heard = { id: jobId, t: 0 };
  $("#listen-h").textContent = liveName(job);
  if (!$("#listen").open) $("#listen").showModal();
  moveListen(t);
}
function moveListen(t) {
  const job = state.data.items.find((j) => j.id === heard?.id);
  if (!job) return;
  heard.t = Math.round(Math.max(0, Math.min((job.yt?.duration || Infinity) - 5, t)));
  $("#listen-p").innerHTML = `<iframe src="${esc(embedSrc(job, { start: heard.t, end: heard.t + 90 }))}" allow="autoplay; encrypted-media" allowfullscreen title="A live a partir de ${fmtT(heard.t)}"></iframe>`;
  $("#listen-t").value = fmtT(heard.t);
  paintListen();
}
function paintListen() {
  const job = state.data.items.find((j) => j.id === heard?.id), s = job && loadSpeech(job);
  const said = s && typeof s === "object" ? (s.segments || []).filter((x) => x[1] > heard.t && x[0] < heard.t + 30).map((x) => x[2]).join(" ") : "";
  $("#listen-s").textContent = said ? `“${said}”` : "";
}
/** Corte novo de uns 30 s a partir de t, já no seu estilo e aberto para editar. */
async function createClip(jobId, t) {
  let id = null;
  const speechNow = speechText(jobId, t);
  try {
    await mutate((d) => {
      const j = d.items.find((x) => x.id === jobId);
      if (!j) throw new Error("Este vídeo saiu da lista.");
      j.clips ||= [];
      let n = j.clips.length + 1;
      while (j.clips.some((c) => c.id === `m${n}`)) n++;
      id = `m${n}`;
      const end = Math.min(j.yt?.duration || Infinity, t + Math.max(30, j.options?.min || 0));
      const c = { id, start: Math.max(0, Math.min(t, end - 5)), end, status: "suggested", manual: true, title: speechNow || `Corte ${fmtT(t)}`, crop_x: 0.5, reasons: ["Adicionado por você"], tags: [] };
      dress(c, curStyle(d), !!j.cam);
      j.clips.push(c);
    }, `shorts: corte manual ${jobId} [skip ci]`);
    if ($("#listen").open) $("#listen").close();
    goClip(jobId, id);
    toast("Corte criado. Ajuste o começo e o fim.");
  } catch (e) { saveFailed(e, () => createClip(jobId, t)); }
}
function speechText(jobId, t) {
  const job = state.data.items.find((j) => j.id === jobId), s = job && loadSpeech(job);
  const seg = s && typeof s === "object" && (s.segments || []).find((x) => x[1] > t + 0.5 && x[0] < t + 10);
  return seg ? seg[2].trim().slice(0, 80) : "";
}
/** Abre um corte de qualquer lugar da página. */
function goClip(jobId, clipId) {
  if ($("#cut-q").value) { $("#cut-q").value = ""; renderSearch(); }
  pv.tab = "trecho";
  if (M.on()) { if (!MIXED.includes(pv.view)) openView(jobId); openClip(jobId, clipId); return; }
  state.sel = jobId;
  state.open[jobId] = clipId;
  if (findClip(state.data, jobId, clipId)[1]?.status === "rejected") state.rejIn = jobId;
  render();
  document.getElementById(`clip-${clipKey(jobId, clipId)}`)?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
/** Toque no gráfico: perto de um corte abre o corte; no resto, toca aquele momento. */
function curveClick(ev, svg) {
  const jobId = svg.closest("[data-job]").dataset.job, job = state.data.items.find((j) => j.id === jobId), box = svg.getBoundingClientRect(), dur = job.yt.duration;
  const x = ev.clientX - box.left, px = (t) => (t / dur) * box.width;
  const near = (job.clips || []).filter((c) => c.status !== "rejected").map((c) => [Math.max(px(c.start) - x, x - px(c.end), 0), c]).sort((a, b) => a[0] - b[0])[0];
  if (near && near[0] <= 9) { goClip(jobId, near[1].id); return; }
  openListen(jobId, (x / box.width) * dur);
}
/** O pico mais alto da live que ainda não virou corte. */
function freePeak(job) {
  const curve = job.curve || [], dur = job.yt?.duration || 0;
  let best = -1, at = 0;
  curve.forEach((v, i) => { const t = ((i + 0.5) / curve.length) * dur; if (v > best && !(job.clips || []).some((c) => t > c.start - 60 && t < c.end + 60)) { best = v; at = t; } });
  return Math.max(0, at - 10);
}

function initListen() {
  const d = $("#listen");
  d.addEventListener("close", () => { $("#listen-p").innerHTML = ""; heard = null; });
  d.addEventListener("click", (e) => {
    const b = e.target.closest("[data-lis]");
    if (!b) return;
    const a = b.dataset.lis;
    if (a === "close") d.close();
    else if (a === "make") { b.disabled = true; createClip(heard.id, heard.t).finally(() => { b.disabled = false; }); }
    else moveListen(heard.t + Number(a));
  });
  $("#listen-t").addEventListener("change", (e) => {
    const t = parseT(e.target.value);
    if (t == null) { toast("Use o formato h:mm:ss, por exemplo 1:13:40.", true); e.target.value = fmtT(heard.t); return; }
    moveListen(t);
  });
}

// ------------------------------------------------------------------ cortar pelas palavras
const WORD_PAD = 12; // segundos de fala mostrados antes e depois do corte
function wordsHtml(job, c, busy) {
  const t = loadSpeech(job);
  if (!t) return "";
  if (t === "loading") return `<p class="muted small">Carregando a fala…</p>`;
  if (typeof t === "string") return "";
  const words = (t.segments || []).filter((s) => s[1] > c.start - WORD_PAD && s[0] < c.end + WORD_PAD).flatMap((s) => s[3] || []).filter((w) => w[1] > c.start - WORD_PAD && w[0] < c.end + WORD_PAD);
  if (words.length < 2) return "";
  const edge = state.wpick[clipKey(job.id, c.id)] || "start";
  const inside = (w) => (w[0] + w[1]) / 2 >= c.start && (w[0] + w[1]) / 2 <= c.end;
  const first = words.findIndex(inside), last = words.findLastIndex(inside);
  return `<div class="wp"><div class="row space wrap"><b class="small">Cortar pelas palavras</b>
      <div class="segs" role="group" aria-label="O que o próximo toque marca">${[["start", "Começo"], ["end", "Fim"]].map(([k, l]) => `<button type="button" class="seg${edge === k ? " on" : ""}" data-act="wedge" data-v="${k}" aria-pressed="${edge === k}" ${busy ? "disabled" : ""}>${l}</button>`).join("")}</div></div>
      <p class="muted small">Toque na ${edge === "start" ? "primeira" : "última"} palavra que quer manter.</p>
      <div class="wp-w">${words.map((w, i) => `<button type="button" data-act="word" data-t0="${w[0]}" data-t1="${w[1]}" class="${i >= first && i <= last && first >= 0 ? "in" : ""}${i === first || i === last ? " edge" : ""}" ${busy ? "disabled" : ""}>${esc(w[2])}</button>`).join("")}</div></div>`;
}
function pickWord(key, job, c, b) {
  const t0 = Number(b.dataset.t0), t1 = Number(b.dataset.t1), edge = state.wpick[key] || "start";
  let start = c.start, end = c.end;
  if (edge === "start") { start = Math.max(0, t0 - 0.1); if (end <= start + 1) end = Math.min(job.yt?.duration || Infinity, start + 20); state.wpick[key] = "end"; }
  else if (t1 <= start + 1) { toast("Essa palavra vem antes do começo. Escolha uma depois."); return; }
  else { end = Math.min(job.yt?.duration || Infinity, t1 + 0.25); state.wpick[key] = "start"; }
  setClipTimes(key, start, end);
}

// ------------------------------------------------------------------ escolhas visuais
const LAYOUTS = [["cam", "Câmera em cima"], ["crop", "Tela cheia"], ["blur", "Vídeo inteiro"]];
const pickBtn = (f, v, on, busy, html) => `<button type="button" class="opt" data-act="pick" data-f="${f}" data-v="${v}" aria-pressed="${on}" ${busy ? "disabled" : ""}>${html}</button>`;
function layoutHtml(c, busy) {
  const cur = ["cam", "crop"].includes(c.layout) ? c.layout : "blur";
  return `<fieldset class="opts"><legend>Enquadramento</legend>${LAYOUTS.map(([v, l]) => pickBtn("layout", v, cur === v, busy, `<span class="dg ${v}" aria-hidden="true"><i></i></span>${l}`)).join("")}</fieldset>`;
}
function subsHtml(job, c, busy) {
  const style = c.sub_style || "classic", dis = busy ? "disabled" : "";
  const font = c.sub_font || "default", color = c.sub_color || SUB_COLORS[0][0], own = !SUB_COLORS.some(([v]) => v === color);
  const said = (phrasesOf(job, c) || []).map((p) => p.shown).find((s) => s.length > 4)?.split(" ").slice(0, 3).join(" ");
  return `<div class="subs-edit"><label class="inline"><input type="checkbox" data-f="subs" ${c.subs ? "checked" : ""} ${dis}> <b class="small">Legenda automática</b></label>
      ${c.subs ? `<fieldset class="opts"><legend>Estilo</legend>${SUB_STYLES.map(([v, l]) => pickBtn("sub_style", v, style === v, busy, `<span class="sx st-${v} sf-${esc(font)}" style="--sc:${esc(color)}">${subText({ ...c, sub_style: v }, v === "pop" ? "Boa!" : said, v === "type" ? 1 : 0)}</span>${esc(l.split(" ")[0])}`)).join("")}</fieldset>
        ${!SUB_PLAIN.includes(style) ? `<fieldset class="swatches"><legend>Cor</legend>${SUB_COLORS.map(([v, l]) => `<label class="sw" title="${l}"><input type="radio" name="subc-${esc(c.id)}" data-f="sub_color" value="${v}" ${(c.sub_color || SUB_COLORS[0][0]) === v ? "checked" : ""} ${dis}>
            <i style="background:${v}"></i><span class="sr-only">${l}</span></label>`).join("")}
            <label class="sw own${own ? " on" : ""}" title="outra cor"><input type="color" data-f="sub_color" value="${esc(color)}" ${dis}><i${own ? ` style="background:${esc(color)}"` : ""}></i><span class="sr-only">outra cor</span></label></fieldset>` : ""}
        <fieldset class="opts fonts"><legend>Letra</legend>${SUB_FONTS.map(([v, l]) => pickBtn("sub_font", v, font === v, busy, `<span class="fx sf-${v}" aria-hidden="true">Ação</span>${l}`)).join("")}</fieldset>
        <fieldset class="opts sizes"><legend>Tamanho da letra</legend>${SUB_SIZES.map(([v, l]) => pickBtn("sub_size", v, (c.sub_size || "medium") === v, busy, l)).join("")}</fieldset>
        ${style !== "film" ? `<label class="inline small sub-up"><input type="checkbox" data-f="sub_upper" ${c.sub_upper !== false ? "checked" : ""} ${dis}> Tudo em maiúsculas</label>` : ""}
        <fieldset class="opts four"><legend>Posição</legend>${SUB_POS.map(([v, l]) => pickBtn("sub_pos", v, (c.sub_pos || "auto") === v, busy, `<span class="ps ${v}" aria-hidden="true"><i></i></span>${l}`)).join("")}</fieldset>` : ""}</div>`;
}

// ------------------------------------------------------------------ edição em abas (computador e celular)
const CLIP_TABS = [["trecho", "Trecho"], ["camera", "Câmera"], ["legenda", "Legenda"], ["tamanho", "Tamanho"]];
const clipTabsHtml = () => `<div class="cl-tabs" role="tablist" aria-label="Partes do corte">${CLIP_TABS.map(([k, l]) => `<button type="button" role="tab" data-cltab="${k}" aria-selected="${pv.tab === k}">${l}</button>`).join("")}</div>`;
function clipTabHtml(job, c, busy) {
  const dis = busy ? "disabled" : "";
  if (pv.tab === "camera") return `${layoutHtml(c, busy)}${c.layout === "cam" ? camEditor(job, busy) : ""}${frameHtml(job, c, busy)}`;
  if (pv.tab === "legenda") return `${subsHtml(job, c, busy)}${phrasesHtml(job, c, busy)}${styleHtml(c, busy)}`;
  if (pv.tab === "tamanho") return `${formatsHtml(c, busy)}${styleHtml(c, busy)}`;
  const words = wordsHtml(job, c, busy);
  return `${words}${rulerHtml(job, c, busy)}
    <div class="grid2e"><label>Início <input data-f="start" inputmode="numeric" value="${fmtT(c.start)}" ${dis}></label><label>Fim <input data-f="end" inputmode="numeric" value="${fmtT(c.end)}" ${dis}></label></div>
    ${titleHtml(job, c, busy)}
    ${!words && c.text ? `<p class="quote small">“${esc(c.text)}”</p>` : ""}`;
}

/** Descartar, Salvar e Gerar, conforme a situação do corte. */
function clipActs(job, clip, c) {
  const dirty = isDirty(job, c), b = (act, label, cls = "ghost", x = "") => `<button type="button" class="${cls}" data-act="${act}" ${x}>${label}</button>`;
  const note = dirty && !["approved", "rendering"].includes(c.status) ? `<p class="small">Mudança guardada neste aparelho. <button type="button" class="link-btn small" data-act="discard-edits">Desfazer</button></p>` : "";
  let btns = "";
  if (["suggested", "error"].includes(c.status)) {
    const kept = isSaved(clip) && !dirty;
    btns = b("reject", "Descartar", "ghost danger") + (c.status === "suggested" ? b("keep", kept ? `${icon("check")}Salvo` : "Salvar", "ghost", `aria-pressed="${kept}"`) : dirty ? b("save", "Salvar") : "") + b("approve", `${icon("cut")}Gerar`, "primary");
  } else if (c.status === "done") {
    btns = (clipFiles(c).length ? b("edit-off", "Ver o vídeo") : "") + (dirty ? b("save", "Salvar") : "") + b("approve", `${icon("refresh")}Gerar de novo`, clipStale(job, clip, c) ? "primary" : "ghost");
  } else if (c.status === "approved") btns = b("unapprove", "Cancelar a geração");
  else if (c.status === "rejected") btns = b("restore", "Restaurar", "primary");
  return note || btns ? `<div class="cl-foot">${note}<div class="cl-btns">${btns}</div></div>` : "";
}

// ------------------------------------------------------------------ corte pronto
/** O corte pronto abre para assistir; a edição fica atrás do botão Editar. */
const showReady = (job, c) => c.status === "done" && clipFiles(c).length > 0 && !state.editing[clipKey(job.id, c.id)];
function readyFiles(c) {
  const files = clipFiles(c), o = c.original || {};
  return [...files.map(([f, x]) => ({ k: f, name: files.length > 1 || f !== "9:16" ? `Editado ${f}` : "Editado", ar: f.replace(":", "/"), url: x.url, size: x.size })),
    ...(o.url && o.status !== "error" ? [{ k: "orig", name: "Original", ar: o.width && o.height ? `${o.width}/${o.height}` : "16/9", url: o.url, size: o.size, note: `${o.height ? `${o.width} × ${o.height}, ` : ""}sem recorte nem legenda` }] : [])];
}
function readyHtml(job, clip, c) {
  const list = readyFiles(c), cur = list.find((x) => x.k === state.watch[clipKey(job.id, c.id)]) || list[0];
  const stale = clipStale(job, clip, c), [w, h] = cur.ar.split("/").map(Number);
  return `<div class="rd">
      ${list.length > 1 ? `<div class="segs" role="group" aria-label="Qual vídeo ver">${list.map((x) => `<button type="button" class="seg${x === cur ? " on" : ""}" data-act="watch" data-v="${x.k}" aria-pressed="${x === cur}">${esc(x.name)}</button>`).join("")}</div>` : ""}
      <video src="${esc(cur.url)}" controls preload="metadata" playsinline style="aspect-ratio:${cur.ar};--ar:${(w / h).toFixed(4)}"></video>
      <p class="muted small">${Math.round((c.rendered?.end ?? c.end) - (c.rendered?.start ?? c.start))} s${cur.size ? ` · ${(cur.size / 1e6).toFixed(0)} MB` : ""}${cur.note ? ` · ${cur.note}` : ""}</p>
      ${c.original?.url && c.original.status !== "error" && c.original.status !== "pending" ? "" : originalHtml(job, c)}
      ${stale ? `<p class="small rd-stale">Este corte mudou depois de gerado. <button type="button" class="link-btn small" data-act="approve">Gerar de novo com as mudanças</button></p>` : ""}
      ${c.fb_reel?.status === "error" ? errorHtml(`Facebook: ${c.fb_reel.error || ""}`, c.fb_reel.run_url) : ""}</div>`;
}
/** Baixar o vídeo que está na tela, copiar o texto do post e publicar o Reel. */
function readyActs(job, c) {
  const list = readyFiles(c), cur = list.find((x) => x.k === state.watch[clipKey(job.id, c.id)]) || list[0], r = c.fb_reel || {};
  const reel = !clipFiles(c).some(([f]) => f === "9:16") ? "" : r.status === "done" && r.url ? `<a class="btn ghost" href="${esc(r.url)}" target="_blank" rel="noopener">${icon("check")}Ver Reel</a>`
    : r.status && r.status !== "error" ? `<button type="button" class="ghost" disabled>${icon("spinner")}Reel saindo</button>`
      : `<button type="button" class="ghost" data-act="reel" title="Publica na sua Página do Facebook">${icon("up")}${r.status === "error" ? "Tentar Reel" : "Publicar Reel"}</button>`;
  return `<div class="cl-foot"><div class="cl-btns"><a class="btn primary" href="${esc(cur.url)}" download>${icon("download")}Baixar</a>
      <button type="button" class="ghost" data-act="caption">${icon("copy")}Texto do post</button><a class="btn ghost" href="redes.html?corte=${encodeURIComponent(`${job.id}/${c.id}`)}">${icon("send")}Postar</a>${reel}</div></div>`;
}

// ------------------------------------------------------------------ fila de geração
const GEN_MIN = 1.4; // minutos por corte e formato, pelas gerações já feitas
/** Cortes sendo gerados e na fila, na ordem em que o servidor pega. */
function genQueue() {
  const all = state.data.items.flatMap((j) => (j.clips || []).filter((c) => ["approved", "rendering"].includes(c.status)).map((c) => [j, c]));
  return [...all.filter(([, c]) => c.status === "rendering"), ...all.filter(([, c]) => c.status === "approved")];
}
function queueHtml() {
  const list = genQueue();
  if (!list.length) return "";
  let wait = list[0][1].status === "rendering" ? 0 : 1; // o servidor leva cerca de 1 min para ligar
  const rows = list.map(([j, c], i) => {
    const run = c.status === "rendering", part = !run ? 0 : /gerando/.test(c.step || "") ? 60 : 25;
    wait += GEN_MIN * clipFormats(c).length * (1 - part / 100);
    const when = `uns ${Math.max(1, Math.round(wait))} min`;
    const late = c.next_try_at && Date.parse(c.next_try_at) > Date.now();
    return `<li data-job="${esc(j.id)}" data-clip="${esc(c.id)}"><div><b class="clamp">${esc(clipName(c))}</b><small class="muted">${run ? esc(c.step || "começando") : late ? esc(c.step || "vai tentar de novo") : i === 0 ? `começa em instantes, ${when}` : `${i + 1}º da fila, ${when}`}</small>
        ${run ? `<span class="gq-b" role="img" aria-label="${part}% feito"><i style="width:${part}%"></i></span>` : ""}</div>
        ${run ? `<small>${when}</small>` : `<button type="button" class="ghost small" data-act="unapprove">Cancelar</button>`}</li>`;
  }).join("");
  return `<section class="gq" aria-label="Fila de geração"><div class="row space"><b>Gerando ${list.length === 1 ? "1 corte" : `${list.length} cortes`}</b><span class="muted small">tudo em uns ${Math.max(1, Math.round(wait))} min</span></div><ul>${rows}</ul></section>`;
}
/** Compara com a versão anterior e avisa quando um corte acaba de ficar pronto (ou falha). */
function noticeDone(before, after) {
  const was = new Set(before.items.flatMap((j) => (j.clips || []).filter((c) => ["approved", "rendering"].includes(c.status)).map((c) => clipKey(j.id, c.id))));
  if (!was.size) return;
  const now = after.items.flatMap((j) => (j.clips || []).filter((c) => was.has(clipKey(j.id, c.id))).map((c) => [j, c]));
  const ok = now.filter(([, c]) => c.status === "done"), bad = now.filter(([, c]) => c.status === "error");
  if (!ok.length && !bad.length) return;
  const [j, c] = (ok[0] || bad[0]);
  const one = ok.length + bad.length === 1;
  setTimeout(() => toast(ok.length ? (one ? `Corte pronto: ${clipName(c)}` : `${ok.length} ${ok.length === 1 ? "corte pronto" : "cortes prontos"}${bad.length ? ` e ${bad.length} com erro` : ""}.`) : `Não consegui gerar: ${clipName(c)}`,
    { error: !ok.length, ms: 12000, action: { label: "Ver", fn: () => { if (one) goClip(j.id, c.id); else openTab("approved"); } } }), 60);
}
