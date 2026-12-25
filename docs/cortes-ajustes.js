"use strict";
// O que os Cortes aprendem com você: a nota que muda com o que você salva e descarta, a sua câmera, a lista de nomes,
// o texto da legenda, os títulos e o seu estilo padrão. Tudo fica em shorts/jobs.json: no corte ou em "prefs".
// Usa as funções e o estado de shorts.js (carregado depois).

// ------------------------------------------------------------------ nota que aprende (cópia de worker/shortspick.py)
const TAG_LABELS = { reacao: "reação sua", grito: "voz alta", nomes: "fala com alguém pelo nome", conversa: "conversa sem reação",
  chat: "chat agitado", clipe: "clipe do público", curto: "corte curto", longo: "corte longo" };
const WHY = [["graca", "Sem graça"], ["conversa", "Só conversa"], ["inicio", "Começou no meio"], ["fim", "Acabou antes"]];
const EDGE = ["inicio", "fim"]; // falam do recorte, não do assunto: não descontam da nota

function verdict(c) {
  if (c.manual || !c.tags) return null;
  if (c.status === "rejected") return [c.tags, false, c.why || null];
  if (c.saved_at || ["approved", "rendering", "done"].includes(c.status)) return [c.tags, true, null];
  return null;
}

/** Pontos que cada característica soma ou tira, comparando com o quanto você costuma salvar no geral. */
function learnModel(data) {
  const rows = [...(data.prefs?.past || []), ...data.items.flatMap((j) => (j.clips || []).map(verdict).filter(Boolean))];
  const kept = rows.filter((r) => r[1]).length;
  const lost = rows.filter((r) => !r[1] && !EDGE.includes(r[2])).length;
  if (kept + lost < 10) return {};
  const p = (kept + 1) / (kept + lost + 2), a = 8, out = {};
  for (const tag of Object.keys(TAG_LABELS)) {
    let k = 0, l = 0;
    for (const [tags, ok, why] of rows) {
      if (!tags.includes(tag) || (!ok && EDGE.includes(why))) continue;
      if (ok) k++;
      else l += (why === "conversa" && tag === "conversa") || (why === "graca" && tag !== "conversa") ? 2 : 1;
    }
    const lo = Math.log((k + a * p) / (l + a * (1 - p))) - Math.log(p / (1 - p));
    const pts = Math.max(-12, Math.min(12, Math.floor(5 * lo + 0.5)));
    if (pts) out[tag] = pts;
  }
  return out;
}

let model = {};
/** Refaz a nota de todos os cortes com o que você já escolheu até agora. */
function rescore() {
  model = learnModel(state.data);
  for (const j of state.data.items) for (const c of j.clips || []) {
    if (!c.tags || c.score == null) continue;
    c.base ??= c.score;
    c.score = Math.max(0, Math.min(100, c.base + learnedPoints(c)));
  }
}
const learnedPoints = (c) => Math.max(-20, Math.min(20, (c.tags || []).reduce((s, t) => s + (model[t] || 0), 0)));

/** "+4 pelas suas escolhas: reação sua" (vazio quando elas não mudam a nota). */
function scoreWhy(c) {
  const pts = learnedPoints(c);
  if (!pts) return "";
  const why = c.tags.filter((t) => (model[t] || 0) * pts > 0).sort((a, b) => Math.abs(model[b]) - Math.abs(model[a])).slice(0, 2).map((t) => TAG_LABELS[t]);
  return `${pts > 0 ? "+" : "−"}${Math.abs(pts)} pelas suas escolhas: ${why.join(" e ")}`;
}

/** Guarda o que os cortes que vão sair da lista ensinaram. */
function keepLessons(d, job) {
  const rows = (job?.clips || []).map(verdict).filter(Boolean);
  if (rows.length) (d.prefs ||= {}).past = [...(d.prefs.past || []).slice(-400), ...rows];
}

// ------------------------------------------------------------------ imagem de cada corte
/** A imagem do momento do corte; sem ela (análises antigas), a do vídeo. */
const stillUrl = (c) => (c.still ? `https://raw.githubusercontent.com/${state.repo}/${BRANCH}/${c.still}` : "");

// ------------------------------------------------------------------ câmera: "É esta a sua?"
const camSure = (job) => !job.cam || job.cam_ok || job.cam_source === "manual";
const camOptions = (job) => (job.cam_options?.length ? job.cam_options : job.cam ? [job.cam] : []);

/** Recorte da câmera numa caixa de largura W. */
function camCropHtml(job, cam, W) {
  const far = frameAr(job), w = W / cam.w, h = w / far, H = Math.round(cam.h * h);
  return `<span class="cam-crop" style="width:${W}px;height:${H}px"><img src="${esc(frameUrl(job))}" alt="Recorte do vídeo" style="width:${w.toFixed(0)}px;height:${h.toFixed(0)}px;left:${(-cam.x * w).toFixed(0)}px;top:${(-cam.y * h).toFixed(0)}px"></span>`;
}

/** Pergunta com um toque. Some quando você confirma ou marca a área à mão. */
function camAsk(job) {
  if (!job.frame || camSure(job) || state.camEdits[job.id]) return "";
  const opts = camOptions(job), i = state.camTry[job.id] || 0, cam = opts[i];
  if (!cam) return `<div class="cam-ask"><p><b>Marque a sua câmera</b><br><span class="muted small">Nenhum dos recortes serviu. Abra um corte, vá em Câmera e arraste sobre a imagem. A partir daí eu procuro igual a ela nos próximos vídeos.</span></p>
      <button type="button" class="ghost small" data-act="cam-again">Ver os recortes de novo</button></div>`;
  return `<div class="cam-ask">${camCropHtml(job, cam, 168)}
      <div><p><b>É esta a sua câmera?</b><br><span class="muted small">${opts.length > 1 ? `Opção ${i + 1} de ${opts.length}. ` : ""}O seu sim vale para este vídeo e ensina a achar nos próximos.</span></p>
      <div class="row"><button type="button" class="primary small" data-act="cam-yes">${icon("check")}Sim</button>
        <button type="button" class="ghost small" data-act="cam-no">Não</button></div></div></div>`;
}

async function camYes(job) {
  const { score, ...cam } = camOptions(job)[state.camTry[job.id] || 0] || {};
  if (!cam.w) return;
  await mutate((d) => {
    const j = d.items.find((x) => x.id === job.id);
    if (!j) return;
    Object.assign(j, { cam, cam_ok: true, cam_status: "done" });
    for (const c of j.clips || []) if (c.status === "suggested" && !c.layout_set && (d.prefs?.style?.layout || "cam") === "cam") c.layout = "cam";
  }, `shorts: camera confirmada ${job.id} [skip ci]`);
  delete state.camTry[job.id];
  toast("Anotado. Vou procurar igual a esta nos próximos vídeos.");
}

// ------------------------------------------------------------------ nomes e correções
const DEFAULT_NAMES = ["Warcraft 3", "Age of Empires 2", "Forkão", "Goku", "Blade Master", "Demon Hunter", "Fortitude"]; // igual a worker/shortstext.py
const namesOf = (d = state.data) => d.prefs?.names || DEFAULT_NAMES;
const bare = (w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/** Quanto duas palavras se parecem (pares de letras em comum, 0 a 1). */
function alike(a, b) {
  const pairs = (w) => { const s = w.toLowerCase().replace(/\s/g, ""); return [...s].slice(1).map((ch, i) => s[i] + ch); };
  const x = pairs(a), y = pairs(b);
  return (2 * x.filter((p) => y.includes(p)).length) / Math.max(1, x.length + y.length);
}

/** O que mudou entre a frase ouvida e a corrigida, quando parece nome: ["crash 3", "Warcraft 3"]. */
function nameFix(from, to) {
  const a = from.split(/\s+/).filter(Boolean), b = to.split(/\s+/).filter(Boolean);
  let i = 0, j = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  while (j < a.length - i && j < b.length - i && a[a.length - 1 - j] === b[b.length - 1 - j]) j++;
  const wrong = a.slice(i, a.length - j).map(bare).join(" ").trim(), right = b.slice(i, b.length - j).map(bare).join(" ").trim();
  if (!wrong || !right || wrong.toLowerCase() === right.toLowerCase()) return null;
  // Só nome próprio vira regra: trocar "mas" por "mais" em todo vídeo estragaria legendas certas
  const proper = right.split(" ").some((w, n) => /^\p{Lu}/u.test(w) && (i + n > 0)) || /\d/.test(right);
  return proper && wrong.length >= 4 && right.split(" ").length <= 4 ? [wrong.toLowerCase(), right] : null;
}

/** Junta as correções feitas nas legendas à lista de nomes. Devolve os nomes novos. */
function learnNames(d, edits, phrases) {
  const added = [];
  for (const [t0, , text] of edits || []) {
    const p = phrases.find((x) => Math.abs(x.t0 - t0) < 0.02);
    const fix = p && nameFix(p.text, text);
    if (!fix) continue;
    const pr = (d.prefs ||= {});
    pr.fixes ||= [];
    // Só vira regra quando soa parecido: trocar uma palavra comum por um nome vale apenas para aquela frase
    if (alike(...fix) >= 0.12 && !pr.fixes.some((f) => f[0] === fix[0])) pr.fixes.push(fix);
    const names = namesOf(d);
    if (!names.some((n) => ` ${n.toLowerCase()} `.includes(` ${fix[1].toLowerCase()} `))) { pr.names = [...names, fix[1]]; added.push(fix[1]); }
  }
  return added;
}

// ------------------------------------------------------------------ texto da legenda
const speech = {}; // transcrição de cada vídeo, baixada quando você abre a legenda ou toca os cortes

function loadSpeech(job) {
  if (!job.transcript) return null;
  const key = `${job.transcript}?v=${encodeURIComponent(job.analyzed_at || "")}`;
  if (speech[key] === undefined) {
    speech[key] = "loading";
    fetch(`https://raw.githubusercontent.com/${state.repo}/${BRANCH}/${key}`).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then((t) => { speech[key] = t; }).catch(() => { speech[key] = "error"; setTimeout(() => { delete speech[key]; }, 20000); })
      .finally(() => document.dispatchEvent(new CustomEvent("cortes:fala", { detail: job.id })));
  }
  return speech[key];
}

/** Frases do corte com o tempo de cada uma: [{t0, t1, text, shown}] ("shown" já com a sua correção), ou null se ainda não há. */
function phrasesOf(job, c) {
  const t = loadSpeech(job);
  if (!t || typeof t === "string") return null;
  const words = (t.segments || []).filter((s) => s[1] > c.start - 1 && s[0] < c.end + 1).flatMap((s) => s[3]).filter((w) => w[0] >= c.start - 0.05 && w[0] < c.end);
  const out = [];
  for (const [a, b, w] of words) {
    const last = out.at(-1);
    if (!last || a - last.t1 > 0.6 || /[.!?…]$/.test(last.text) || last.n >= 8 || (last.n >= 4 && /,$/.test(last.text))) out.push({ t0: a, t1: b, text: w, n: 1 });
    else { last.t1 = b; last.text += ` ${w}`; last.n++; }
  }
  for (const p of out) p.shown = (c.sub_edits || []).find((e) => Math.abs(e[0] - p.t0) < 0.02)?.[2] ?? p.text;
  return out;
}

function phrasesHtml(job, c, busy) {
  if (!c.subs) return "";
  const list = phrasesOf(job, c);
  let body;
  if (!list) {
    const st = loadSpeech(job);
    body = `<p class="muted small">${st === "loading" ? "Carregando a fala…" : st === "error" ? "Não consegui carregar a fala. Tente de novo em instantes." : "Este vídeo ainda não tem transcrição."}</p>`;
  } else if (!list.length) {
    body = `<p class="muted small">Não há fala transcrita neste trecho. Se houver, ela é lida na hora de gerar.</p>`;
  } else {
    body = `<ol class="phr">${list.map((p) => `<li><button type="button" class="ghost icon-only" data-act="hear" data-t="${p.t0}" aria-label="Ouvir a frase de ${fmtT(p.t0)}" title="Ouvir a frase">${icon("play")}</button>
        <input data-phr="${p.t0}|${p.t1}" value="${esc(p.shown)}" class="${p.shown === p.text ? "" : "edited"}" aria-label="Legenda de ${fmtT(p.t0)}" ${busy ? "disabled" : ""}></li>`).join("")}</ol>
      <p class="muted small">Corrija direto na linha; apague tudo para tirar a frase. Nome corrigido aqui entra na sua lista e vale para os próximos vídeos.</p>`;
  }
  return `<div class="phr-box"><b class="small">Texto da legenda</b>${body}</div>`;
}

function editPhrase(input) {
  const card = input.closest(".clip"), key = clipKey(card.dataset.job, card.dataset.clip);
  const [job, clip] = findClip(state.data, card.dataset.job, card.dataset.clip);
  const [t0, t1] = input.dataset.phr.split("|").map(Number), c = view(job, clip);
  const p = phrasesOf(job, c)?.find((x) => Math.abs(x.t0 - t0) < 0.02);
  const text = input.value.trim().replace(/\s+/g, " ");
  const rest = (c.sub_edits || []).filter((e) => Math.abs(e[0] - t0) >= 0.02);
  editClip(key, { sub_edits: p && text === p.text ? rest : [...rest, [t0, t1, text]].sort((a, b) => a[0] - b[0]) });
}

// ------------------------------------------------------------------ título
function titleHtml(job, c, busy) {
  const dis = busy ? "disabled" : "";
  const opts = c.titles || [];
  const more = c.titles_status === "pending" ? `<p class="muted small">${icon("spinner")} Escrevendo três títulos…</p>`
    : `${c.titles_status === "error" ? errorHtml(`Títulos: ${c.titles_error || ""}`) : ""}<button type="button" class="ghost small" data-act="titles" ${dis}>${opts.length ? "Outras três opções" : "Sugerir títulos"}</button>`;
  return `<div class="ttl"><label>Título<input data-f="title" maxlength="90" value="${esc(c.title)}" ${dis}></label>
      ${opts.length ? `<div class="ttl-opts" role="group" aria-label="Títulos sugeridos">${opts.map((t) => `<button type="button" class="ttl-o" data-act="title-pick" data-title="${esc(t)}" aria-pressed="${t === c.title}" ${dis}>${esc(t)}</button>`).join("")}</div>` : ""}
      ${more}
      <label class="inline"><input type="checkbox" data-f="title_on" ${c.title_on ? "checked" : ""} ${dis}> Mostrar o título na tela nos 3 primeiros segundos</label></div>`;
}

// ------------------------------------------------------------------ o seu estilo
const STYLE_KEYS = ["layout", "subs", "sub_style", "sub_color", "sub_pos", "sub_font", "sub_size", "sub_upper", "formats", "title_on"];
const styleOf = (c) => ({ layout: c.layout, subs: c.subs !== false, sub_style: c.sub_style || "classic", sub_color: c.sub_color || SUB_COLORS[0][0],
  sub_pos: c.sub_pos || "auto", sub_font: c.sub_font || "default", sub_size: c.sub_size || "medium", sub_upper: c.sub_upper !== false, formats: clipFormats(c), title_on: !!c.title_on });
const BASE_STYLE = { layout: "cam", subs: true, sub_style: "classic", sub_color: "#ffd43b", sub_pos: "auto", sub_font: "default", sub_size: "medium", sub_upper: true, formats: ["9:16"], title_on: false };
const curStyle = (d = state.data) => ({ ...BASE_STYLE, ...(d.prefs?.style || {}) });
const sameStyle = (a, b) => STYLE_KEYS.every((k) => String(a[k]) === String(b[k]));

function styleText(s) {
  const name = (list, v) => (list.find((x) => x[0] === v) || [])[1] || v;
  const layout = { cam: "câmera em cima", crop: "tela cheia", blur: "vídeo inteiro com fundo desfocado" }[s.layout] || s.layout;
  const sub = s.subs ? `legenda ${name(SUB_STYLES, s.sub_style).toLowerCase()}${SUB_PLAIN.includes(s.sub_style) ? "" : ` em ${name(SUB_COLORS, s.sub_color)}`}, letra ${name(SUB_FONTS, s.sub_font).toLowerCase()} ${name(SUB_SIZES, s.sub_size).toLowerCase()}${s.sub_upper || s.sub_style === "film" ? "" : " sem maiúsculas"}, posição ${name(SUB_POS, s.sub_pos).toLowerCase()}` : "sem legenda";
  return `${layout}, ${sub}, ${s.formats.join(" + ")}${s.title_on ? ", título na tela" : ""}`;
}

/** Um corte ainda não revisado, no estilo dado ("câmera em cima" só onde a câmera foi achada). */
function dress(c, s, hasCam) {
  Object.assign(c, { ...s, layout: s.layout === "cam" && !hasCam ? "crop" : s.layout, formats: [...s.formats] });
}

function styleHtml(c, busy) {
  const mine = styleOf(c);
  if (sameStyle(mine, curStyle())) return `<p class="muted small">${icon("check")} Este é o seu estilo padrão.</p>`;
  return `<button type="button" class="ghost small" data-act="style-save" ${busy ? "disabled" : ""}>Usar este estilo nos próximos cortes</button>`;
}

/** Guarda o estilo e veste com ele os cortes que você ainda não revisou nem mexeu. */
async function saveStyle(style) {
  await mutate((d) => {
    const old = curStyle(d);
    (d.prefs ||= {}).style = style;
    for (const j of d.items) for (const c of j.clips || []) {
      if (!isWaiting(c) || c.layout_set || c.manual) continue;
      if (sameStyle({ ...styleOf(c), layout: old.layout }, old)) dress(c, style, !!j.cam);
    }
  }, "shorts: estilo padrão [skip ci]");
}

// ------------------------------------------------------------------ painel "Nomes e estilo"
function renderPrefs() {
  const el = $("#prefs");
  if (!el || el.contains(document.activeElement)) return; // não apaga o que você está digitando
  const fixes = state.data.prefs?.fixes || [], style = curStyle();
  el.innerHTML = `<h2 id="prefs-h">Nomes e estilo</h2>
    <label>Nomes que aparecem nas suas lives, separados por vírgula
      <textarea id="pf-names" rows="3" spellcheck="false">${esc(namesOf().join(", "))}</textarea></label>
    <p class="muted small">Jogos, heróis, jogadores. A transcrição passa a reconhecer estes nomes nas próximas análises.</p>
    <div class="row"><button type="button" class="primary small" data-pf="names">${icon("check")}Salvar nomes</button></div>
    ${fixes.length ? `<h3>Correções aprendidas</h3><ul class="pf-fix">${fixes.map(([a, b], i) => `<li><span>“${esc(a)}” vira <b>${esc(b)}</b></span>
      <button type="button" class="ghost icon-only" data-pf="unfix" data-i="${i}" aria-label="Apagar a correção de ${esc(a)}">${icon("x")}</button></li>`).join("")}</ul>` : ""}
    <h3>Estilo dos próximos cortes</h3>
    <p class="small">${esc(styleText(style).replace(/^./, (x) => x.toUpperCase()))}.</p>
    ${sameStyle(style, BASE_STYLE) ? `<p class="muted small">Para mudar, deixe um corte do seu jeito e toque em “Usar este estilo nos próximos cortes”.</p>`
      : `<button type="button" class="ghost small" data-pf="unstyle">Voltar ao estilo original</button>`}`;
}

async function prefsClick(ev) {
  const b = ev.target.closest("[data-pf]");
  if (!b) return;
  const act = b.dataset.pf;
  b.disabled = true;
  try {
    if (act === "names") {
      const seen = new Set(), names = $("#pf-names").value.split(/[,\n]/).map((s) => s.trim()).filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
      await mutate((d) => { (d.prefs ||= {}).names = names; }, "shorts: lista de nomes [skip ci]");
      toast("Nomes salvos.");
    } else if (act === "unfix") {
      const gone = state.data.prefs.fixes[Number(b.dataset.i)];
      await mutate((d) => { d.prefs.fixes = (d.prefs?.fixes || []).filter((f) => f[0] !== gone[0]); }, "shorts: apagar correção [skip ci]");
    } else if (act === "unstyle") {
      await saveStyle(BASE_STYLE);
      toast("Os próximos cortes voltam ao estilo original.");
    }
  } catch (e) { toast(e.message, true); }
  b.disabled = false;
  document.activeElement?.blur?.();
  renderPrefs();
}
