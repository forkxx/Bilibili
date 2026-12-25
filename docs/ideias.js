"use strict";
// Página "Ideias": mural de postagens de outros perfis usadas como referência, e "Fazer a minha versão", que pede
// ao Claude ideias parecidas para os seus jogos. Tudo fica em ideias/referencias.json; o GitHub Actions
// (worker/ideias.py) busca os dados de cada post e gera as ideias. Prints enviados vão para ideias/in/.

const DATA_PATH = "ideias/referencias.json";
const PROFILES_PATH = "data/tag-profiles.json";
const WORKFLOW = "ideias.yml";
const BRANCH = "main";
const MAX_UPLOAD_EDGE = 2000;
const TAGS = ["Gancho", "Formato", "Edição", "Thumb", "Texto", "Tema"];
const PLAT_COLOR = {
  YouTube: "#e03131", Shorts: "#e03131", TikTok: "#111", Instagram: "#d6336c", Reels: "#d6336c",
  Facebook: "#1877f2", X: "#111", Reddit: "#ff4500", Twitch: "#9146ff", Bilibili: "#fb7299",
  Threads: "#111", Bluesky: "#1185fe", Kwai: "#ff7a00",
};

const $ = (s, el = document) => el.querySelector(s);
const esc = uiEsc;
const state = {
  repo: "", token: "", data: { items: [] }, sha: null, imgs: {}, timer: null,
  games: ["WC3", "AOE2", "AOM", "BFME2"], game: "", tags: new Set(), shot: null, filter: "", q: "", open: new Set(),
};

// ------------------------------------------------------------------ utils
function b64encodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decodeUtf8(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
async function blobToB64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const fmtN = (n) => Number(n).toLocaleString("pt-BR", { notation: n >= 10000 ? "compact" : "standard", maximumFractionDigits: 1 });

function platformOf(url) {
  let u;
  try { u = new URL(url); } catch (_) { return "Link"; }
  const h = u.hostname.toLowerCase().replace(/^(www|m)\./, ""), p = u.pathname.toLowerCase();
  if (["youtube.com", "youtu.be", "music.youtube.com"].includes(h)) return p.startsWith("/shorts/") ? "Shorts" : "YouTube";
  if (h.endsWith("tiktok.com")) return "TikTok";
  if (h.endsWith("instagram.com")) return /^\/reels?\//.test(p) ? "Reels" : "Instagram";
  if (h.endsWith("facebook.com") || h === "fb.watch") return "Facebook";
  if (["x.com", "twitter.com", "mobile.twitter.com"].includes(h)) return "X";
  if (h.endsWith("reddit.com") || h === "redd.it") return "Reddit";
  if (h.endsWith("twitch.tv")) return "Twitch";
  if (h.endsWith("bilibili.com") || h === "b23.tv") return "Bilibili";
  if (h.endsWith("threads.net") || h.endsWith("threads.com")) return "Threads";
  if (h === "bsky.app") return "Bluesky";
  if (h.endsWith("kwai.com")) return "Kwai";
  return h || "Link";
}

/** Tira parâmetros de rastreio para reconhecer o mesmo post colado de novo. */
function cleanUrl(raw) {
  const m = String(raw || "").match(/https?:\/\/\S+/);
  if (!m) return "";
  try {
    const u = new URL(m[0]);
    [...u.searchParams.keys()].forEach((k) => { if (/^(utm_|si$|igsh|igshid|is_from_webapp|sender_device|_r$|_t$|feature$|share)/i.test(k)) u.searchParams.delete(k); });
    u.hash = "";
    return u.toString();
  } catch (_) { return ""; }
}

// ------------------------------------------------------------------ GitHub API
async function gh(path, opts = {}) {
  const res = await ghFetch(`https://api.github.com/repos/${state.repo}${path}`, {
    cache: "no-store",
    ...opts,
    headers: {
      Accept: opts.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      Authorization: `Bearer ${state.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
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
  if (opts.raw) return res.blob();
  return res.status === 204 ? null : res.json();
}

async function loadData() {
  try {
    const f = await gh(`/contents/${DATA_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const changed = f.sha !== state.sha;
    state.data = JSON.parse(b64decodeUtf8(f.content));
    state.data.items ||= [];
    state.sha = f.sha;
    return changed;
  } catch (e) {
    if (e.status !== 404) throw e;
    const changed = state.sha !== "";
    state.data = { items: [] };
    state.sha = "";
    return changed;
  }
}

/** Lê a versão mais nova, aplica `fn` e grava. Repete em caso de conflito. */
async function mutate(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await loadData();
    fn(state.data);
    try {
      const body = { message, branch: BRANCH, content: b64encodeUtf8(JSON.stringify(state.data, null, 2) + "\n") };
      if (state.sha) body.sha = state.sha;
      const res = await gh(`/contents/${DATA_PATH}`, { method: "PUT", body: JSON.stringify(body) });
      state.sha = res.content.sha;
      cachePut("ideias", state.data);
      render();
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

/** Imagem do repositório (funciona também com repositório privado): baixa com o token e vira blob: URL. */
async function repoImg(path) {
  if (!state.imgs[path]) {
    state.imgs[path] = gh(`/contents/${path}?ref=${BRANCH}`, { raw: true })
      .then((b) => URL.createObjectURL(b))
      .catch((e) => { delete state.imgs[path]; throw e; });
  }
  return state.imgs[path];
}

// ------------------------------------------------------------------ formulário
function chipsHtml(list, isOn, attr) {
  return list.map((v) => `<button type="button" class="chip" ${attr}="${esc(v.value)}" aria-pressed="${isOn(v.value)}">${esc(v.label)}</button>`).join("");
}

function renderForm() {
  $("#id-game").innerHTML = chipsHtml([{ value: "", label: "Qualquer" }, ...state.games.map((g) => ({ value: g, label: g }))],
    (v) => v === state.game, "data-game");
  $("#id-tags").innerHTML = chipsHtml(TAGS.map((t) => ({ value: t, label: t })), (v) => state.tags.has(v), "data-tag");
  $("#id-filter").innerHTML = [["", "Todos"], ...state.games.map((g) => [g, g])]
    .map(([v, l]) => `<button type="button" data-f="${esc(v)}" aria-pressed="${state.filter === v}">${esc(l)}</button>`).join("");
}

async function loadProfiles() {
  try {
    const f = await gh(`/contents/${PROFILES_PATH}?ref=${BRANCH}`);
    const names = (JSON.parse(b64decodeUtf8(f.content)).profiles || []).map((p) => p.name).filter(Boolean);
    if (names.length) { state.games = names; renderForm(); render(); }
  } catch (_) { /* fica a lista padrão */ }
}

function showShot(src) {
  const box = $("#id-preview");
  box.classList.toggle("hidden", !src);
  if (src) box.querySelector("img").src = src;
}

async function pickFile(file) {
  if (!file) return;
  const img = await createImageBitmap(file).catch(() => null);
  if (!img) { toast("Não consegui abrir essa imagem.", true); return; }
  const f = Math.min(1, MAX_UPLOAD_EDGE / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * f); c.height = Math.round(img.height * f);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.88));
  state.shot = blob;
  $("#id-more").open = true;
  showShot(URL.createObjectURL(blob));
}

function resetForm() {
  $("#id-url").value = ""; $("#id-note").value = ""; $("#id-file").value = "";
  state.tags.clear(); state.shot = null; showShot(""); renderForm();
}

async function submit() {
  const url = cleanUrl($("#id-url").value);
  if (!url && !state.shot) { toast("Cole o link de uma postagem (ou envie um print).", true); return; }
  const dup = url && state.data.items.find((i) => i.url === url);
  if (dup) {
    toast("Esse post já está no mural.");
    state.open.add(dup.id); render();
    document.querySelector(`[data-ref="${CSS.escape(dup.id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  const btn = $("#id-go");
  btn.disabled = true;
  try {
    const id = newId();
    const item = {
      id, url, created_at: new Date().toISOString(), game: state.game, tags: [...state.tags],
      note: $("#id-note").value.trim(), meta_status: url ? "new" : "done",
      meta: { platform: url ? platformOf(url) : "Print" },
    };
    if (state.shot) {
      const path = `ideias/in/${id}.jpg`;
      toast("Enviando o print…");
      await gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify({
        message: `ideias: print da referência ${id}`, branch: BRANCH, content: await blobToB64(state.shot) }) });
      item.image = path;
    }
    if ($("#id-auto").checked) item.gen = { status: "new", game: state.game };
    await mutate((d) => { d.items.push(item); }, `ideias: nova referência ${id}`);
    state.open.add(id);
    toast(item.gen ? "Guardado. As ideias ficam prontas em 1 a 2 minutos." : "Guardado no mural.");
    resetForm();
    poll();
  } catch (e) {
    failToast(e, submit);
  } finally {
    btn.disabled = false;
  }
}

// ------------------------------------------------------------------ mural
const busyGen = (i) => ["new", "working"].includes(i.gen?.status);
const busy = (i) => i.meta_status === "new" || busyGen(i);

function matches(i) {
  if (state.filter && i.game !== state.filter && !(i.versions || []).some((v) => v.game === state.filter)) return false;
  if (!state.q) return true;
  const m = i.meta || {};
  const hay = [i.url, i.note, i.game, ...(i.tags || []), m.title, m.text, m.author, m.platform,
    ...(i.versions || []).flatMap((v) => [v.structure, ...(v.ideas || []).map((x) => x.title)])].join(" ").toLowerCase();
  return state.q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

function statsHtml(st = {}) {
  return [["views", "views"], ["likes", "curtidas"], ["comments", "comentários"]]
    .filter(([k]) => st[k]).map(([k, l]) => `<span>${fmtN(st[k])} ${l}</span>`).join('<span class="sep"></span>');
}

function ideaHtml(x, n) {
  return `<li class="idea">
      <div class="row space wrap"><h4>${n}. ${esc(x.title)}</h4>${x.game ? `<span class="badge info">${esc(x.game)}</span>` : ""}</div>
      <p><b>Gancho:</b> ${esc(x.hook)}</p>
      <p class="muted small">${esc(x.format)} · <b>Material:</b> ${esc(x.material)}</p>
      ${(x.outline || []).length ? `<ol class="steps-list">${x.outline.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : ""}
      ${x.caption ? `<div class="caption"><p>${esc(x.caption)}</p><button type="button" class="ghost small" data-act="copy" data-text="${esc(x.caption)}"><i data-icon="copy"></i>Copiar legenda</button></div>` : ""}
    </li>`;
}

function versionHtml(v, idx, total) {
  const label = `${v.game || "Todos os jogos"}${v.hint ? ` · “${v.hint}”` : ""}`;
  return `<div class="version">
      <p class="muted small">${total > 1 ? `Versão ${idx + 1} de ${total} · ` : ""}${esc(label)} · ${timeHtml(v.at, fmtAgo(v.at))}</p>
      <p><b>Por que prende:</b> ${esc(v.why)}</p>
      <p><b>Estrutura:</b> ${esc(v.structure)}</p>
      <ol class="ideas">${(v.ideas || []).map((x, i) => ideaHtml(x, i + 1)).join("")}</ol>
    </div>`;
}

function genPanelHtml(i) {
  const g = i.gen?.game ?? i.game ?? "";
  const opts = [["", "Qualquer jogo"], ...state.games.map((x) => [x, x])]
    .map(([v, l]) => `<option value="${esc(v)}" ${v === g ? "selected" : ""}>${esc(l)}</option>`).join("");
  return `<div class="gen-form">
      <label>Para qual jogo<select data-gen-game>${opts}</select></label>
      <label>Pedido extra <span class="muted">(opcional)</span><input data-gen-hint placeholder="ex.: algo para a final do torneio, mais engraçado, só Reels"></label>
    </div>`;
}

function refHtml(i) {
  const m = i.meta || {};
  const plat = m.platform || platformOf(i.url);
  const img = i.image || m.thumb || "";
  const versions = i.versions || [];
  const last = versions[versions.length - 1];
  const open = state.open.has(i.id);
  const g = i.gen || {};
  const title = m.title || (i.meta_status === "new" ? "Lendo o post…" : i.url || "Print");
  return `
  <article class="card ref" data-ref="${esc(i.id)}">
    <div class="ref-top">
      <div class="ref-img">${img ? `<img data-src="${esc(img)}" alt="">` : `<div class="ref-ph">${icon("image")}</div>`}
        <span class="plat" style="background:${PLAT_COLOR[plat] || "#5f6672"}">${esc(plat)}</span></div>
      <div class="ref-body">
        <h3 class="clamp">${esc(title)}</h3>
        <p class="meta">${[
          m.author ? `<span>${m.author_url ? `<a href="${esc(m.author_url)}" target="_blank" rel="noopener">${esc(m.author)}</a>` : esc(m.author)}</span>` : "",
          statsHtml(m.stats), `<span>guardado ${timeHtml(i.created_at, fmtAgo(i.created_at))}</span>`,
        ].filter(Boolean).join('<span class="sep"></span>')}</p>
        ${m.text && m.text !== m.title ? `<p class="small ref-text clamp">${esc(m.text)}</p>` : ""}
        <div class="row wrap tagrow">${i.game ? `<span class="badge info">${esc(i.game)}</span>` : ""}
          ${(i.tags || []).map((t) => `<span class="badge ready">${esc(t)}</span>`).join("")}
          ${i.meta_status === "new" ? badgeHtml("Lendo o post", "busy", "spinner") : ""}</div>
        ${i.note ? `<p class="small note">“${esc(i.note)}”</p>` : ""}
        ${i.meta_status === "error" && !i.image ? `<p class="small warn">${icon("alert")}${esc(i.meta_error || "Não consegui ler o post.")}
          <label class="btn ghost small id-file">Enviar print<input type="file" accept="image/*" class="sr-only" data-shot></label></p>` : ""}
        <div class="row wrap ref-btns">
          ${busyGen(i) ? badgeHtml(g.step || "Pensando nas ideias", "busy", "spinner")
            : `<button type="button" class="primary small" data-act="${last ? "toggle" : "gen-open"}">${icon("bulb")}${last ? (open ? "Esconder as ideias" : `Ver as ideias (${versions.reduce((a, v) => a + (v.ideas || []).length, 0)})`) : "Fazer a minha versão"}</button>`}
          ${i.url ? `<a class="btn ghost small" href="${esc(i.url)}" target="_blank" rel="noopener">${icon("external")}Abrir o post</a>` : ""}
          <button type="button" class="ghost small icon-only" data-act="remove" aria-label="Remover" title="Remover">${icon("trash")}</button>
        </div>
      </div>
    </div>
    ${g.status === "error" ? `${errorHtml(g.error, g.log_url)}<div class="row end"><button type="button" class="ghost small" data-act="gen-retry">${icon("refresh")}Tentar de novo</button></div>` : ""}
    <div class="ref-ideas ${open ? "" : "hidden"}">
      ${versions.length ? versionHtml(last, versions.length - 1, versions.length) : ""}
      ${versions.length > 1 ? `<details><summary>Versões anteriores (${versions.length - 1})</summary>${versions.slice(0, -1).reverse()
        .map((v, k) => versionHtml(v, versions.length - 2 - k, versions.length)).join("")}</details>` : ""}
      ${busyGen(i) ? "" : `<div class="gen-box">
        <h4>${versions.length ? "Pedir mais ideias" : "Fazer a minha versão"}</h4>
        ${genPanelHtml(i)}
        <div class="row end"><button type="button" class="primary small" data-act="gen">${icon("bulb")}${versions.length ? "Gerar mais 4" : "Gerar 4 ideias"}</button></div>
      </div>`}
    </div>
  </article>`;
}

function render() {
  const all = state.data.items || [];
  const items = [...all].reverse().filter(matches);
  $("#id-count").textContent = all.length ? `· ${all.length}` : "";
  $("#refs").innerHTML = items.length ? items.map(refHtml).join("")
    : all.length ? `<p class="muted">Nada no mural com esse filtro.</p>`
    : `<div class="card empty"><p><b>O mural está vazio.</b></p><p class="muted">Cole acima o link de um post que chamou sua atenção, de qualquer rede. Com “Já fazer a minha versão” marcado, o Claude já devolve 4 ideias para os seus jogos.</p></div>`;
  hydrateIcons($("#refs"));
  $("#refs").querySelectorAll("img[data-src]").forEach(async (img) => {
    try { img.src = await repoImg(img.dataset.src); } catch (_) { img.closest(".ref-img")?.classList.add("noimg"); }
  });
}

async function onAction(btn) {
  const art = btn.closest("[data-ref]");
  const id = art?.dataset.ref;
  const item = state.data.items.find((j) => j.id === id);
  if (!item) return;
  const act = btn.dataset.act;
  try {
    if (act === "toggle" || act === "gen-open") {
      state.open.has(id) ? state.open.delete(id) : state.open.add(id);
      render();
      if (act === "gen-open") document.querySelector(`[data-ref="${CSS.escape(id)}"] [data-gen-game]`)?.focus();
    } else if (act === "gen" || act === "gen-retry") {
      const game = act === "gen" ? $("[data-gen-game]", art).value : (item.gen?.game ?? item.game ?? "");
      const hint = act === "gen" ? $("[data-gen-hint]", art).value.trim() : (item.gen?.hint || "");
      const more = (item.versions || []).length > 0;
      btn.disabled = true;
      await mutate((d) => {
        const j = d.items.find((x) => x.id === id);
        if (j) j.gen = { status: "new", game, hint, more };
      }, `ideias: gerar ideias ${id}`);
      state.open.add(id); render();
      toast("Pedido enviado. As ideias ficam prontas em 1 a 2 minutos.");
      poll();
    } else if (act === "remove") {
      const before = JSON.parse(JSON.stringify(item));
      await mutate((d) => { d.items = d.items.filter((j) => j.id !== id); }, `ideias: remover ${id}`);
      const undo = () => mutate((d) => { d.items.push(before); }, `ideias: desfazer remoção ${id}`).then(render).catch((e) => failToast(e, undo));
      toast("Referência removida.", { action: { label: "Desfazer", fn: undo } });
    } else if (act === "copy") {
      await navigator.clipboard.writeText(btn.dataset.text);
      toast("Legenda copiada.");
    }
  } catch (e) {
    failToast(e, () => onAction(btn));
    btn.disabled = false;
  }
}

/** Print enviado depois, num cartão que a rede não deixou ler. */
async function attachShot(input) {
  const id = input.closest("[data-ref]")?.dataset.ref;
  const file = input.files[0];
  if (id && file) sendShot(id, file);
}
async function sendShot(id, file) {
  try {
    const img = await createImageBitmap(file);
    const f = Math.min(1, MAX_UPLOAD_EDGE / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * f); c.height = Math.round(img.height * f);
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", 0.88));
    const path = `ideias/in/${id}.jpg`;
    toast("Enviando o print…");
    let sha;
    try { sha = (await gh(`/contents/${path}?ref=${BRANCH}`)).sha; } catch (_) { /* novo */ }
    await gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify({
      message: `ideias: print da referência ${id}`, branch: BRANCH, content: await blobToB64(blob), ...(sha ? { sha } : {}) }) });
    delete state.imgs[path];
    await mutate((d) => { const j = d.items.find((x) => x.id === id); if (j) { j.image = path; j.meta_error = null; } }, `ideias: print ${id}`);
    toast("Print guardado.");
  } catch (e) { failToast(e, () => sendShot(id, file)); }
}

// ------------------------------------------------------------------ atualização
async function refresh() {
  try {
    if (await loadData()) { cachePut("ideias", state.data); render(); }
  } catch (e) {
    failToast(e, refresh);
  }
}

/** Enquanto houver pedido andando, olha de novo a cada 8 s. */
function poll() {
  clearTimeout(state.timer);
  state.timer = setTimeout(async () => {
    await refresh();
    if ((state.data.items || []).some(busy)) poll();
  }, 8000);
}

async function init() {
  state.repo = localStorage.getItem("yt2bili.repo") || "";
  state.token = localStorage.getItem("yt2bili.token") || "";
  const ok = !!(state.repo && state.token);
  $("#need-token").classList.toggle("hidden", ok);
  $("#add").classList.toggle("hidden", !ok);
  $("#list-wrap").classList.toggle("hidden", !ok);
  $("#link-actions").href = `https://github.com/${state.repo}/actions/workflows/${WORKFLOW}`;
  if (!ok) return;

  renderForm();
  $("#id-game").addEventListener("click", (e) => { const b = e.target.closest("[data-game]"); if (b) { state.game = b.dataset.game; renderForm(); } });
  $("#id-tags").addEventListener("click", (e) => {
    const b = e.target.closest("[data-tag]");
    if (!b) return;
    const t = b.dataset.tag;
    state.tags.has(t) ? state.tags.delete(t) : state.tags.add(t);
    b.setAttribute("aria-pressed", String(state.tags.has(t)));
  });
  $("#id-filter").addEventListener("click", (e) => { const b = e.target.closest("[data-f]"); if (b) { state.filter = b.dataset.f; renderForm(); render(); } });
  $("#id-q").addEventListener("input", (e) => { state.q = e.target.value.trim(); render(); });
  $("#id-url").addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });
  $("#id-file").addEventListener("change", (e) => pickFile(e.target.files[0]));
  $("#id-clear").onclick = () => { state.shot = null; showShot(""); $("#id-file").value = ""; };
  $("#id-go").onclick = submit;
  $("#btn-refresh").onclick = refresh;
  $("#btn-run").onclick = async () => {
    try {
      await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: JSON.stringify({ ref: BRANCH }) });
      toast("Processamento disparado. Começa em alguns segundos.");
      poll();
    } catch (e) { failToast(e, () => $("#btn-run").click()); }
  };
  $("#refs").addEventListener("click", (ev) => { const b = ev.target.closest("[data-act]"); if (b) onAction(b); });
  $("#refs").addEventListener("change", (ev) => { if (ev.target.matches("[data-shot]")) attachShot(ev.target); });
  // colar um print (Ctrl+V) fora de um campo de texto também funciona
  document.addEventListener("paste", (ev) => {
    const f = [...(ev.clipboardData?.files || [])].find((x) => x.type.startsWith("image/"));
    if (f) { ev.preventDefault(); pickFile(f); }
  });
  // ideias.html?url=<link> (ou ?text= do Compartilhar do celular) já abre com o link preenchido
  const qs = new URLSearchParams(location.search);
  const pre = cleanUrl(qs.get("url") || qs.get("text") || "");
  if (pre) { $("#id-url").value = pre; $("#id-url").focus(); }

  const cached = cacheGet("ideias");
  if (cached) { state.data = cached; render(); }
  loadProfiles();
  await refresh();
  render();
  if ((state.data.items || []).some(busy)) poll();
}

init();
