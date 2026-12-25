"use strict";
// Tocar os cortes em sequência ("modo Tinder"): um player só passa pelos cortes sugeridos, e com o corte tocando você
// salva o rascunho (direita) ou descarta (esquerda). As decisões vão para shorts/jobs.json em lotes, sem ligar o
// servidor: salvar grava `saved_at` no corte, que continua "suggested" e aparece em "Salvos" para editar e gerar depois.
// Usa as funções e o estado de shorts.js. O mesmo player fica aberto do começo ao fim porque o celular só deixa
// continuar com som, sem novo toque, no player em que você já tocou.

const TV = (() => {
  const STORE = "vitrine.cortesDecisoes";
  const SEND_MS = 4000;    // junta as decisões seguidas numa gravação só
  const GUARD_MS = 600;    // o corte trocou sozinho: ignora o toque que era para o anterior
  const SWIPE_PX = 90;
  let list = [], at = -1, kind = "all", choice = {}, player = null, clock = 0, swipe = null;
  let changedAt = 0, asked = 0, arrived = false, opened = 0, sending = null, sendTimer = 0;

  const dlg = () => $("#tv");
  const el = (k) => dlg().querySelector(`[data-tv="${k}"]`);
  const alive = (job) => { const left = vodDaysLeft(job); return left == null || left > 0; };
  const keyOf = ([j, c]) => clipKey(j, c); // itens da lista: [id do vídeo, id do corte]

  // ---------------------------------------------------------------- decisões ainda não gravadas
  // { "video/corte": { to: "saved" | "rejected" | "back", was: { status, saved_at }, why, set: { start, end } } }; ficam no
  // aparelho até gravar. `why`: motivo do descarte (opcional). `set`: início e fim esticados aqui, com ou sem decisão.
  const readPend = () => { try { return JSON.parse(localStorage.getItem(STORE) || "{}"); } catch (_) { return {}; } };
  const writePend = (p) => { if (Object.keys(p).length) localStorage.setItem(STORE, JSON.stringify(p)); else localStorage.removeItem(STORE); };

  function applyTo(clip, d) {
    if (!clip || !["suggested", "error", "rejected"].includes(clip.status)) return; // já aprovado em outro lugar
    if (d.set) Object.assign(clip, d.set);
    if (d.to !== "rejected" && d.to) delete clip.why;
    if (d.to === "saved") { clip.status = "suggested"; clip.saved_at = d.at; }
    else if (d.to === "rejected") { clip.status = "rejected"; delete clip.saved_at; if (d.why) clip.why = d.why; else delete clip.why; }
    else if (d.to === "back") {
      clip.status = d.was.status;
      if (d.was.saved_at) clip.saved_at = d.was.saved_at; else delete clip.saved_at;
    }
  }

  /** Grava as decisões pendentes numa gravação só. Se falhar, elas continuam guardadas para a próxima vez. */
  async function flush() {
    clearTimeout(sendTimer);
    if (sending) { await sending.catch(() => {}); }
    const batch = readPend(), keys = Object.keys(batch);
    if (!keys.length) return;
    sending = mutate((d) => {
      for (const k of keys) applyTo(findClip(d, ...k.split("/"))[1], batch[k]);
    }, `shorts: revisar ${keys.length} corte(s) [skip ci]`);
    try {
      await sending;
      const now = readPend();
      for (const k of keys) if (JSON.stringify(now[k]) === JSON.stringify(batch[k])) delete now[k];
      writePend(now);
      for (const k of keys) { // o tempo esticado já está gravado: deixa de ser edição pendente
        const e = state.edits[k], set = batch[k].set;
        if (e && set && e.start === set.start && e.end === set.end) { delete e.start; delete e.end; if (!Object.keys(e).length) delete state.edits[k]; }
      }
    } finally { sending = null; }
  }
  function later() {
    clearTimeout(sendTimer);
    sendTimer = setTimeout(() => flush().then(() => note("")).catch((e) => note(`Ainda não gravei: ${friendlyError(e.message).title}. Vou tentar de novo.`)), SEND_MS);
  }

  // ---------------------------------------------------------------- lista
  /** Cortes que dá para tocar: "all" (faltam revisar), "top", "saved" ou o id de um vídeo. */
  function clipsOf(k) {
    const pend = readPend();
    const free = (pairs) => pairs.filter(([j, c]) => alive(j) && !pend[clipKey(j.id, c.id)]?.to);
    if (k === "top") return free(topClips());
    if (k === "saved") return free(savedClips());
    const jobs = k === "all" ? [...state.data.items].reverse() : state.data.items.filter((j) => j.id === k);
    return free(jobs.flatMap((j) => sortClips((j.clips || []).filter(isWaiting)).map((c) => [j, c])));
  }

  /** Botão "Tocar os N cortes" (vazio quando não há o que tocar). */
  function button(k, label = "") {
    const n = clipsOf(k).length;
    if (!n) return "";
    return `<button type="button" class="primary small" data-tvplay="${esc(k)}">${icon("play")}${label || (n === 1 ? "Tocar o corte" : `Tocar os ${n} cortes`)}</button>`;
  }

  // ---------------------------------------------------------------- players (Twitch e YouTube com os mesmos comandos)
  const scripts = {};
  const loadScript = (src) => (scripts[src] ||= new Promise((ok, no) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = ok;
    s.onerror = () => { delete scripts[src]; s.remove(); no(new Error("player")); };
    document.head.appendChild(s);
  }));
  const hms = (t) => `${Math.floor(t / 3600)}h${Math.floor((t % 3600) / 60)}m${Math.floor(t % 60)}s`;

  async function twitchPlayer(host, id, start) {
    await loadScript("https://player.twitch.tv/js/embed/v1.js");
    if (!host.isConnected) return null; // fechou enquanto carregava
    const p = new Twitch.Player(host.id, { video: `v${id}`, time: hms(start), parent: [location.hostname || "localhost"], width: "100%", height: "100%", autoplay: true, muted: false });
    p.addEventListener(Twitch.Player.PLAYBACK_BLOCKED, () => note("Toque no play do vídeo para começar. Depois os cortes seguem sozinhos."));
    p.addEventListener(Twitch.Player.PLAYING, () => note(""));
    // O setVideo da Twitch ignora o tempo (o VOD novo abre do zero): o pulo para o corte vai assim que ele carrega
    let cur = id, jump = null;
    return {
      type: "twitch",
      load(v, t) { if (v !== cur) { cur = v; jump = t; p.setVideo(`v${v}`); } else if (jump != null) jump = t; else p.seek(t); p.play(); },
      seek: (t) => p.seek(t),
      time() {
        const v = String(p.getVideo() || "").replace(/^v/, "");
        if (v && v !== cur) return null;
        if (jump != null) { if (v && !p.isPaused()) { p.seek(jump); jump = null; } return null; }
        return p.getCurrentTime();
      },
      paused: () => p.isPaused(), ended: () => p.getEnded(), play: () => p.play(), pause: () => p.pause(),
    };
  }

  async function youtubePlayer(host, id, start) {
    await loadScript("https://www.youtube.com/iframe_api");
    for (let i = 0; !window.YT?.Player && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
    if (!window.YT?.Player) throw new Error("player");
    if (!host.isConnected) return null;
    let cur = id, ready = false, wait = null;
    const p = new YT.Player(host, { width: "100%", height: "100%", videoId: id, host: "https://www.youtube-nocookie.com",
      playerVars: { autoplay: 1, playsinline: 1, rel: 0, start: Math.floor(start) },
      events: { onReady: () => { ready = true; if (wait) p.loadVideoById(wait); else p.playVideo(); }, onStateChange: (e) => { if (e.data === 1) note(""); },
        onAutoplayBlocked: () => note("Toque no play do vídeo para começar. Depois os cortes seguem sozinhos.") } });
    return {
      type: "youtube",
      load(v, t) {
        if (!ready) { cur = v; wait = { videoId: v, startSeconds: t }; return; }
        if (v === cur) { p.seekTo(t, true); p.playVideo(); } else { cur = v; p.loadVideoById({ videoId: v, startSeconds: t }); }
      },
      seek: (t) => ready && p.seekTo(t, true),
      time: () => (ready && p.getVideoData?.()?.video_id === cur ? p.getCurrentTime() : null),
      paused: () => !ready || ![1, 3].includes(p.getPlayerState()), ended: () => ready && p.getPlayerState() === 0,
      play: () => ready && p.playVideo(), pause: () => ready && p.pauseVideo(),
    };
  }

  const current = () => (list[at] ? findClip(state.data, ...list[at]) : []);

  async function cue() {
    const [job, clip] = current();
    if (!clip) return;
    const c = view(job, clip), type = isTwitch(job) ? "twitch" : "youtube";
    const id = type === "twitch" ? twitchVodId(job.url) : job.yt?.id || youtubeId(job.url);
    asked = Date.now();
    arrived = false;
    if (player?.type === type) { player.load(id, c.start); return; }
    if (player?.loading === type) return; // ao abrir, o player novo vai para o corte que estiver na tela
    try { player?.pause?.(); } catch (_) { /* player saindo */ }
    const run = opened;
    player = { loading: type };
    el("stage").innerHTML = `<div id="tv-player"></div>`;
    try {
      const p = await (type === "twitch" ? twitchPlayer : youtubePlayer)($("#tv-player"), id, c.start);
      if (!p || run !== opened) return;
      player = p;
      if (list[at] && keyOf(list[at]) !== clipKey(job.id, clip.id)) cue(); // passou de corte enquanto o player carregava
    } catch (_) {
      if (run !== opened) return;
      player = null;
      el("stage").innerHTML = `<div class="tv-fail">${icon("alert")}<p>Não consegui abrir o player ${type === "twitch" ? "da Twitch" : "do YouTube"}. Confira a internet ou o bloqueador de anúncios.</p>
        <button type="button" class="primary small" data-tvact="retry">${icon("refresh")}Tentar de novo</button></div>`;
    }
  }

  /** Quatro vezes por segundo: anda a barra do corte e passa para o próximo quando ele termina. */
  function tick() {
    const [job, clip] = current();
    if (!clip || !player?.time || rest) return;
    const c = view(job, clip);
    let t = null, paused = true, ended = false;
    try { t = player.time(); paused = player.paused(); ended = player.ended(); } catch (_) { return; }
    const since = (Date.now() - asked) / 1000;
    if (!arrived) {
      // Logo depois de trocar, o player ainda responde com o tempo do corte anterior
      if (t != null && t >= c.start - 4 && t <= c.start + since + 4) arrived = true;
      else if (since > 3 && !paused) { asked = Date.now(); player.seek(c.start); }
      if (!arrived) return;
    }
    const p = phrasesOf(job, c)?.find((x) => t >= x.t0 - 0.1 && t <= x.t1 + 0.4), said = p?.shown;
    // A palavra da vez é estimada pelo tempo da frase; no vídeo gerado, vale o tempo de cada palavra
    const n = said ? said.split(" ").length : 0, at = n ? Math.min(n - 1, Math.max(0, Math.floor(((t - p.t0) / Math.max(0.1, p.t1 - p.t0)) * n))) : 0;
    const line = el("card").querySelector(".subline");
    const shown = said ? `${at}|${said}` : "";
    if (line && shown !== line.dataset.t) { line.dataset.t = shown; line.innerHTML = said ? subText(c, said, at) : ""; }
    el("card").querySelector(".pv-title")?.classList.toggle("off", t - c.start > 3);
    el("bar").style.width = `${Math.min(100, Math.max(0, ((t - c.start) / (c.end - c.start)) * 100))}%`;
    followSpeech(t);
    if ((t >= c.end || (ended && since > 3)) && !swipe) { if (auto()) move(1, true); else cue(); } // sem avanço automático, repete até você decidir
  }

  // ---------------------------------------------------------------- tela
  function note(text) { const n = el("note"); if (n) { n.textContent = text; n.classList.toggle("hidden", !text); } }
  const AUTO = "vitrine.cortesAvanca";
  const auto = () => localStorage.getItem(AUTO) === "1";
  let rest = false; // pausa entre uma live e outra

  /** Onde você está: a live, o corte dentro dela e quantos minutos faltam. */
  function where() {
    const [job] = current(), long = (from, to) => list.slice(from, to).reduce((s, x) => { const [j, c] = findClip(state.data, ...x); if (!c) return s; const v = view(j, c); return s + v.end - v.start; }, 0);
    const mins = (s) => (s < 60 ? "menos de 1 min" : `uns ${Math.round(s / 60)} min`);
    let a = 0, b = list.length;
    if (kind !== "top" && job) { a = at; b = at + 1; while (a > 0 && list[a - 1][0] === job.id) a--; while (b < list.length && list[b][0] === job.id) b++; }
    el("count").textContent = `${kind === "top" || !job ? "Corte" : `${liveName(job)} ·`} ${at - a + 1} de ${b - a}`;
    el("left").textContent = b - a === list.length ? `Faltam ${mins(long(at, b))}` : `Faltam ${mins(long(at, b))} desta live e ${mins(long(at, list.length))} no total`;
    el("segs").innerHTML = b - a > 40 ? "" : list.slice(a, b).map((x, i) => `<i class="${i + a === at ? "now" : choice[keyOf(x)] === "saved" ? "ok" : choice[keyOf(x)] === "rejected" ? "no" : ""}"></i>`).join("");
  }

  /** A fala do corte, palavra por palavra; a que está sendo dita acende. */
  function sayHtml(job, c) {
    const t = loadSpeech(job), words = t && typeof t === "object" ? (t.segments || []).flatMap((s) => s[3] || []) : [];
    const list = phrasesOf(job, c);
    if (!list?.length) return esc(c.text || "");
    const span = (a, b, w) => `<span data-t0="${a}" data-t1="${b}">${esc(w)}</span>`;
    return list.map((p) => (p.shown !== p.text ? span(p.t0, p.t1, p.shown) : words.filter((w) => w[0] >= p.t0 - 0.01 && w[0] <= p.t1 + 0.01 && w[1] <= p.t1 + 0.01).map((w) => span(...w)).join(" "))).join(" ");
  }
  function followSpeech(t) {
    const box = el("say"), spans = box ? [...box.querySelectorAll("span")] : [];
    const now = spans.findLast((s) => Number(s.dataset.t0) <= t + 0.1), old = box?.querySelector(".now");
    if (now === old || !now) return;
    old?.classList.remove("now");
    now.classList.add("now");
    box.scrollTop = now.offsetTop - box.clientHeight / 2 + 10;
  }

  /** Fim de uma live: resumo dela e a escolha de parar ou seguir. */
  function paintRest() {
    const prev = list[at - 1][0], [job] = current(), mine = list.filter((x) => x[0] === prev), n = (v) => mine.filter((x) => choice[keyOf(x)] === v).length;
    const s = n("saved"), r = n("rejected"), open = mine.length - s - r;
    where();
    dlg().classList.add("tv-rest");
    el("card").innerHTML = `<h3>Live terminada: ${s} ${s === 1 ? "salvo" : "salvos"}, ${r} ${r === 1 ? "descartado" : "descartados"}${open ? `, ${open} sem decisão` : ""}</h3>
      <p class="muted">Próxima: ${esc(liveName(job))}, ${esc(liveWhen(job).split(" · ")[0])}. ${esc(el("left").textContent)}.</p>
      <div class="row wrap"><button type="button" class="ghost" data-tvact="prev">${icon("left")}Voltar ao último</button><button type="button" class="ghost" data-tvact="close">Parar aqui</button>
        <button type="button" class="primary" data-tvact="go-on">Continuar</button></div>`;
    el("card").querySelector('[data-tvact="go-on"]').focus({ preventScroll: true });
  }

  const count = (v) => Object.values(choice).filter((x) => x === v).length;

  function paint() {
    const done = at >= list.length;
    dlg().classList.toggle("tv-done", done);
    dlg().classList.remove("tv-rest");
    if (done) { el("count").textContent = "Fim da lista"; el("left").textContent = ""; el("segs").innerHTML = ""; } else where();
    el("tally").innerHTML = `<span class="tv-ok">${icon("check")}${count("saved")}<span class="sr-only"> salvos</span></span><span class="tv-no">${icon("x")}${count("rejected")}<span class="sr-only"> descartados</span></span>`;
    el("bar").style.width = "0%";
    if (done) { paintEnd(); return; }
    const [job, clip] = current();
    const card = el("card");
    if (!clip) { card.innerHTML = `<p class="muted">Este corte saiu da lista.</p>`; return; }
    const c = view(job, clip), mine = choice[keyOf(list[at])];
    const left = vodDaysLeft(job);
    const long = c.end - c.start, dur = job.yt?.duration || Infinity, was = first[keyOf(list[at])];
    const grown = was && (was.start !== c.start || was.end !== c.end);
    loadSpeech(job);
    card.innerHTML = `<span class="tv-stamp ok" aria-hidden="true">Salvar</span><span class="tv-stamp no" aria-hidden="true">Descartar</span>
      <div class="tv-cols"><div class="tv-info"><div class="row space"><b class="tv-time">${fmtT(c.start)} – ${fmtT(c.end)} <span class="muted small">(${Math.round(c.end - c.start)} s)</span></b>
        <span class="muted small">${mine === "saved" ? `<b class="tv-ok">Salvo</b> · ` : mine === "rejected" ? `<b class="tv-no">Descartado</b> · ` : ""}${c.score != null ? `nota ${esc(c.score)}` : ""}</span></div>
      <h3 class="clamp">${esc(clipName(c))}</h3>
      <div class="tv-say" data-tv="say">${sayHtml(job, c)}</div>
      <p class="muted small tv-src">${esc(liveName(job))}, ${esc(liveWhen(job).split(" · ")[0])}${left != null && left < 3 ? ` · <span class="vod-left soon">o VOD sai da Twitch em ${daysText(left)}</span>` : ""}</p>
      <div class="tv-trim" role="group" aria-label="Esticar o corte">
        <button type="button" class="ghost small" data-tvact="longer-start" ${c.start <= 0 || long >= 175 ? "disabled" : ""}>+5 s antes</button>
        <button type="button" class="ghost small" data-tvact="longer-end" ${c.end >= dur || long >= 175 ? "disabled" : ""}>+5 s depois</button>
        <button type="button" class="ghost small" data-tvact="restart">${icon("refresh")}Do começo</button>
        ${grown ? `<button type="button" class="link-btn small" data-tvact="trim-undo">Voltar aos ${Math.round(was.end - was.start)} s</button>` : ""}</div>
      <div class="chips">${[...(c.reasons || []).slice(0, 3), scoreWhy(c)].filter(Boolean).map((x) => `<span class="chip">${esc(x)}</span>`).join("")}</div>
      <label class="inline small tv-auto"><input type="checkbox" data-tvauto ${auto() ? "checked" : ""}> Passar sozinho no fim</label>
      <p class="muted small tv-tip">Arraste este cartão: direita salva, esquerda descarta.<span class="tv-keys"> No teclado: → salva, ← descarta, ↓ pula, ↑ volta, espaço pausa.</span></p></div>
      <figure class="tv-mini">${previewBox(job, c, 126)}<figcaption class="muted small">Como fica</figcaption></figure></div>`;
    dlg().querySelector('[data-tvact="saved"]').setAttribute("aria-pressed", mine === "saved");
    dlg().querySelector('[data-tvact="rejected"]').setAttribute("aria-pressed", mine === "rejected");
    dlg().querySelector('[data-tvact="prev"]').disabled = at === 0;
  }

  function paintEnd() {
    const s = count("saved"), r = count("rejected"), rest = list.length - s - r;
    el("card").innerHTML = `<h3>Você passou por ${list.length === 1 ? "1 corte" : `${list.length} cortes`}</h3>
      <p>${s} ${s === 1 ? "salvo" : "salvos"}, ${r} ${r === 1 ? "descartado" : "descartados"}${rest ? ` e ${rest} sem decisão, que ${rest === 1 ? "continua" : "continuam"} ${kind === "saved" ? "nos salvos" : "para revisar"}` : ""}.</p>
      <div class="row wrap"><button type="button" class="ghost" data-tvact="prev">${icon("left")}Voltar ao último</button>
        ${rest ? `<button type="button" class="ghost" data-tvact="again">${icon("refresh")}Tocar os que faltam</button>` : ""}
        <button type="button" class="primary" data-tvact="${s ? "saved-list" : "close"}">${s ? "Ver os salvos" : "Fechar"}</button></div>`;
  }

  function show(i, byItself = false) {
    const from = at;
    at = Math.max(0, Math.min(list.length, i));
    changedAt = byItself ? Date.now() : 0;
    rest = kind === "all" && at === from + 1 && !!list[at] && !!list[from] && list[at][0] !== list[from][0];
    if (rest) { paintRest(); try { player?.pause?.(); } catch (_) { /* ainda abrindo */ } return; }
    paint();
    if (at < list.length) cue(); else { try { player?.pause?.(); } catch (_) { /* ainda abrindo */ } }
  }
  const move = (d, byItself) => show(at + d, byItself);

  let first = {}; // início e fim de cada corte ao abrir

  /** Estica o corte sem sair da reprodução. Antes: volta para ouvir o começo novo; depois: só segue tocando. */
  function trim(how) {
    const [job, clip] = current(), k = keyOf(list[at]);
    if (!clip) return;
    const c = view(job, clip);
    const set = how === "undo" ? { ...first[k] } : how === "start" ? { start: Math.max(0, Math.round((c.start - 5) * 10) / 10), end: c.end }
      : { start: c.start, end: Math.min(job.yt?.duration || Infinity, Math.round((c.end + 5) * 10) / 10) };
    const back = set.start !== c.start;
    state.edits[k] = { ...(state.edits[k] || {}), ...set };
    const p = readPend();
    p[k] = { ...(p[k] || { to: null, was: opening[k] }), set };
    writePend(p);
    later();
    changedAt = 0;
    paint();
    if (back) cue();
  }

  /** Depois de descartar: um toque diz o motivo e ajuda a nota dos próximos. Quem não quiser só segue. */
  function askWhy(k) {
    whyFor = k;
    const box = el("why");
    box.classList.toggle("hidden", !k);
    box.innerHTML = k ? `<span class="small">Descartado. Por quê?</span>${WHY.map(([v, l]) => `<button type="button" class="ghost small" data-tvwhy="${v}">${l}</button>`).join("")}` : "";
  }
  function tellWhy(v) {
    const k = whyFor, p = readPend();
    if (!k) return;
    p[k] = { ...(p[k] || { was: opening[k], at: new Date().toISOString() }), to: "rejected", why: v };
    writePend(p);
    later();
    whyFor = null;
    el("why").innerHTML = `<span class="small">${icon("check")} Anotado: ${WHY.find((w) => w[0] === v)[1].toLowerCase()}.</span>`;
  }
  let whyFor = null;

  /** Salva ou descarta o corte que está tocando e já passa para o próximo. Repetir a mesma escolha desfaz. */
  function decide(to) {
    if (rest || at >= list.length || Date.now() - changedAt < GUARD_MS) return;
    const [, clip] = current(), k = keyOf(list[at]);
    if (!clip) { move(1); return; }
    const p = readPend();
    const was = p[k]?.was || opening[k];
    const undo = choice[k] === to;
    if (undo) delete choice[k]; else choice[k] = to;
    const set = p[k]?.set ? { set: p[k].set } : {};
    p[k] = undo ? { to: "back", was, ...set } : { to, was, at: new Date().toISOString(), ...set };
    writePend(p);
    later();
    askWhy(!undo && to === "rejected" ? k : null);
    if (undo) paint(); else { fly(to); move(1); }
  }
  let opening = {}; // como cada corte estava ao abrir, para poder desfazer

  /** O cartão sai para o lado da escolha; o vídeo fica parado para o player não achar que saiu da tela. */
  function fly(to) {
    const old = el("card"), ghost = old.cloneNode(true);
    ghost.removeAttribute("data-tv");
    ghost.setAttribute("aria-hidden", "true");
    ghost.classList.add("tv-ghost", to === "saved" ? "ok" : "no");
    old.parentNode.appendChild(ghost);
    old.style.transform = "";
    old.className = "tv-card";
    setTimeout(() => ghost.remove(), 260);
  }

  // ---------------------------------------------------------------- abrir e fechar
  function open(k) {
    rest = false;
    at = -1;
    list = clipsOf(k).map(([j, c]) => [j.id, c.id]);
    if (!list.length) { toast("Nenhum corte para tocar aqui."); return; }
    kind = k;
    choice = {};
    opening = Object.fromEntries(list.map((x) => { const c = findClip(state.data, ...x)[1]; return [keyOf(x), { status: c.status, saved_at: c.saved_at || null }]; }));
    first = Object.fromEntries(list.map((x) => { const [j, c] = findClip(state.data, ...x), v = view(j, c); return [keyOf(x), { start: v.start, end: v.end }]; }));
    askWhy(null);
    state.playing = null;
    opened++;
    render(); // para a prévia que estava tocando
    dlg().showModal();
    note("");
    show(0);
    clearInterval(clock);
    clock = setInterval(tick, 250);
  }

  async function closed() {
    clearInterval(clock);
    opened++;
    player = null;
    swipe = null;
    el("stage").innerHTML = "";
    const s = count("saved"), r = count("rejected");
    try {
      await flush();
      render();
      if (s || r) toast(`${s} ${s === 1 ? "corte salvo" : "cortes salvos"} e ${r} ${r === 1 ? "descartado" : "descartados"}.`);
    } catch (e) { toast(`Suas escolhas estão guardadas neste aparelho, mas ainda não gravei no GitHub. ${e.message}`, true); }
  }

  function showSaved() {
    dlg().close();
    flush().catch(() => {}).then(() => {
      if (!savedClips().length) return;
      if (M.on()) openView("saved"); else selectJob("saved");
    });
  }

  function act(a) {
    if (a === "go-on") { rest = false; askWhy(null); paint(); cue(); return; }
    if (rest && !["prev", "close"].includes(a)) return;
    if (a === "saved" || a === "rejected") decide(a);
    else if (a === "next") move(1);
    else if (a === "prev") move(-1);
    else if (a === "retry" || a === "restart") cue();
    else if (a === "longer-start") trim("start");
    else if (a === "longer-end") trim("end");
    else if (a === "trim-undo") trim("undo");
    else if (a === "close") dlg().close();
    else if (a === "saved-list") showSaved();
    else if (a === "again") { list = list.filter((x) => !choice[keyOf(x)]); choice = {}; show(0); }
  }

  function init() {
    const d = dlg();
    document.addEventListener("click", (e) => { const b = e.target.closest("[data-tvplay]"); if (b) open(b.dataset.tvplay); });
    d.addEventListener("click", (e) => { const w = e.target.closest("[data-tvwhy]"); if (w) { tellWhy(w.dataset.tvwhy); return; } const b = e.target.closest("[data-tvact]"); if (b) act(b.dataset.tvact); });
    d.addEventListener("close", closed);
    d.addEventListener("change", (e) => { if (e.target.matches("[data-tvauto]")) localStorage.setItem(AUTO, e.target.checked ? "1" : "0"); });
    document.addEventListener("cortes:fala", (e) => { // a fala chegou com o corte já tocando
      const [job, clip] = d.open && !rest && at < list.length ? current() : [];
      if (clip && job.id === e.detail && el("say")) el("say").innerHTML = sayHtml(job, view(job, clip));
    });
    d.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || at >= list.length) return;
      const a = { ArrowRight: "saved", ArrowLeft: "rejected", ArrowDown: "next", ArrowUp: "prev" }[e.key];
      if (a) { e.preventDefault(); if (!e.repeat) act(a); }
      else if (e.key === " " && !e.target.closest("button, input")) { e.preventDefault(); if (player?.time) { if (player.paused()) player.play(); else player.pause(); } }
    });
    // Arrastar o cartão para os lados
    const card = el("card");
    card.addEventListener("pointerdown", (e) => {
      if (at >= list.length || e.button || e.target.closest("button, a, label") || rest) return;
      swipe = { x: e.clientX, dx: 0 };
      card.setPointerCapture(e.pointerId);
    });
    card.addEventListener("pointermove", (e) => {
      if (!swipe) return;
      swipe.dx = e.clientX - swipe.x;
      card.style.transform = `translateX(${swipe.dx}px) rotate(${swipe.dx / 40}deg)`;
      card.className = `tv-card drag${swipe.dx > SWIPE_PX ? " ok" : swipe.dx < -SWIPE_PX ? " no" : ""}`;
    });
    const drop = (e) => {
      if (!swipe) return;
      const { dx } = swipe;
      swipe = null;
      const to = e.type === "pointercancel" ? null : dx > SWIPE_PX ? "saved" : dx < -SWIPE_PX ? "rejected" : null;
      const same = to && choice[keyOf(list[at])] === to; // já estava assim: arrastar de novo só segue adiante
      if (same) move(1); else if (to) decide(to);
      card.style.transform = "";
      card.className = "tv-card";
    };
    card.addEventListener("pointerup", drop);
    card.addEventListener("pointercancel", drop);
  }

  return { init, button, flush, isOpen: () => dlg().open };
})();
