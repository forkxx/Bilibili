"use strict";
// Página Copiar: os títulos da conta que ainda estão com o prefixo antigo, um por vez, os prefixos de jogo
// (de prefixos.js) e as notas. A lista de vídeos vem de data/bilibili.json (gravado pelo workflow).

const BRANCH = "main";
const BILI_LIST_PATH = "data/bilibili.json";
const $ = (s) => document.querySelector(s);
const repo = localStorage.getItem("yt2bili.repo") || "";
const token = localStorage.getItem("yt2bili.token") || "";

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const copyBtn = (text, label = "Copiar") =>
  `<button type="button" class="small copy-btn" data-copy="${esc(text)}" aria-label="${esc(label)}: ${esc(text)}">${icon("copy")}<span>Copiar</span></button>`;

function renderPrefixes() {
  $("#prefix-list").innerHTML = GAME_PREFIX_RULES.map(([, prefix, name]) => `
    <li class="copy-row">
      <div class="copy-main"><span class="copy-big" lang="zh-CN">${esc(prefix)}</span><span class="muted small">${esc(name)}</span></div>
      ${copyBtn(prefix)}
    </li>`).join("");
}

async function loadBiliList() {
  if (!repo) throw new Error("no-repo");
  if (token) {
    const res = await fetch(`https://api.github.com/repos/${repo}/contents/${BILI_LIST_PATH}?ref=${BRANCH}&t=${Date.now()}`, {
      cache: "no-store", headers: { Accept: "application/vnd.github.raw+json", Authorization: `Bearer ${token}` },
    });
    if (res.ok) return res.json();
  }
  const res = await fetch(`https://raw.githubusercontent.com/${repo}/${BRANCH}/${BILI_LIST_PATH}?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  return res.json();
}

// Um título por vez. O que você marca como feito fica guardado neste navegador e some da lista; se a Bilibili
// ainda mostrar o título antigo depois de GRACE (a troca passa por revisão), o vídeo volta com um aviso.
const DONE_KEY = "vitrine.copiar.feitos", AT_KEY = "vitrine.copiar.onde";
const GRACE = 48 * 3600000;
const todo = { all: [], checked: null, done: JSON.parse(localStorage.getItem(DONE_KEY) || "{}"), at: localStorage.getItem(AT_KEY), list: false };

const saveDone = () => localStorage.setItem(DONE_KEY, JSON.stringify(todo.done));
function goTitle(bv) {
  todo.at = bv || null;
  if (bv) localStorage.setItem(AT_KEY, bv); else localStorage.removeItem(AT_KEY);
}
const stillOld = (v) => todo.done[v.bv] && Date.parse(todo.checked) - todo.done[v.bv] > GRACE;
const leftTitles = () => todo.all.filter((v) => !todo.done[v.bv] || stillOld(v));

async function loadTodo() {
  let data;
  try {
    data = await loadBiliList();
  } catch (e) {
    $("#todo-list").innerHTML = e.message === "no-repo"
      ? `<p class="muted small">Conecte o site ao GitHub em <a href="./#configurar">Configurar</a> para ver a lista.</p>`
      : `<p class="muted small">Não consegui ler a lista de vídeos da conta. ${esc(plainError(e.message))} <button type="button" class="link-btn" data-reload>Tentar de novo</button></p>`;
    return;
  }
  todo.checked = data.checked_at;
  todo.all = (data.videos || []).map((v) => ({ ...v, novo: gamePrefix(v.title) })).filter((v) => v.novo !== v.title);
  // Já saiu da lista da Bilibili: não precisa mais lembrar
  for (const bv of Object.keys(todo.done)) if (!todo.all.some((v) => v.bv === bv)) delete todo.done[bv];
  saveDone();
  renderTodo();
}

function renderTodo() {
  const box = $("#todo-list"), left = leftTitles(), total = todo.all.length;
  $("#todo-n").textContent = left.length ? `(${left.length})` : "";
  if (!left.length) {
    box.innerHTML = `<p class="muted small">${icon("check")} ${total ? "Você já passou por todos. Os títulos novos aparecem aqui quando a Bilibili aprovar a troca." : "Todos os títulos da conta já estão com o prefixo novo."}</p>`;
    return;
  }
  const v = left.find((x) => x.bv === todo.at) || left[0];
  const done = total - left.length;
  box.innerHTML = `
    <div class="one-title">
      <div class="one-bar"><span class="track" aria-hidden="true"><b style="width:${(100 * done) / total}%"></b></span>
        <span class="muted small">${done} de ${total} ${total === 1 ? "feito" : "feitos"}</span></div>
      ${stillOld(v) ? `<p class="one-back small">${icon("alert")}<span>Você marcou este como feito, mas a Bilibili ainda mostra o título antigo.</span></p>` : ""}
      <p class="muted small one-old">Hoje: ${esc(v.title)}</p>
      <p class="copy-title one-new">${esc(v.novo)}</p>
      <div class="one-steps">
        <button type="button" class="copy-btn" data-copy="${esc(v.bv)}">${icon("copy")}<span data-l="Copiar BV">Copiar BV</span></button>
        <button type="button" class="copy-btn" data-copy="${esc(v.novo)}">${icon("copy")}<span data-l="Copiar título">Copiar título</span></button>
        <button type="button" class="primary" data-done="${esc(v.bv)}">${icon("check")}Feito, próximo</button>
      </div>
      <p class="muted small one-foot"><a href="https://www.bilibili.com/video/${esc(v.bv)}" target="_blank" rel="noopener">${esc(v.bv)}</a>
        ${left.length > 1 ? ` · <button type="button" class="link-btn" data-skip="${esc(v.bv)}">Pular este</button>` : ""}</p>
    </div>
    <details class="one-list"${todo.list ? " open" : ""}><summary>Ver os ${left.length} de uma vez</summary>
      <ol class="copy-list">${left.map((x) => `
        <li class="copy-row"${x === v ? ' aria-current="true"' : ""}>
          <div class="copy-main"><button type="button" class="one-pick" data-pick="${esc(x.bv)}">${esc(x.novo)}</button><span class="muted small">${esc(x.bv)}</span></div>
          ${copyBtn(x.novo, "Copiar título")}
        </li>`).join("")}</ol></details>
    <p class="muted small">Lista lida em ${esc(fmtFull(todo.checked))}.</p>`;
}

const nextAfter = (bv) => { const l = leftTitles(), i = l.findIndex((x) => x.bv === bv); return l[(i + 1) % l.length]?.bv; };

$("#todo-list").addEventListener("click", (e) => {
  const near = (q) => e.target.closest(q);
  let b;
  if (near("[data-reload]")) { loadTodo(); return; }
  if ((b = near("[data-skip]"))) goTitle(nextAfter(b.dataset.skip));
  else if ((b = near("[data-pick]"))) { goTitle(b.dataset.pick); renderTodo(); $("#todo").scrollIntoView({ block: "start" }); return; }
  else if ((b = near("[data-done]"))) {
    const bv = b.dataset.done, before = todo.done[bv], next = nextAfter(bv);
    todo.done[bv] = Date.now();
    saveDone();
    goTitle(next === bv ? null : next);
    toast("Título marcado como feito.", { action: { label: "Desfazer", fn: () => {
      if (before) todo.done[bv] = before; else delete todo.done[bv];
      saveDone();
      goTitle(bv);
      renderTodo();
    } } });
  } else return;
  renderTodo();
  (document.querySelector("#todo-list .one-steps button") || $("#todo-h")).focus({ preventScroll: true });
});
$("#todo-list").addEventListener("toggle", (e) => { if (e.target.matches(".one-list")) todo.list = e.target.open; }, true);

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  await copyText(b.dataset.copy);
  toast(`Copiado: ${b.dataset.copy}`);
  if (b.classList.contains("copy-btn")) {
    b.classList.add("done");
    const l = b.querySelector("span");
    l.textContent = "Copiado";
    setTimeout(() => { b.classList.remove("done"); l.textContent = l.dataset.l || "Copiar"; }, 1800);
  }
});

// ------------------------------------------------------------------ notas criptografadas (PC ↔ celular)
// notas/notas.json guarda só o texto criptografado (AES-GCM, chave tirada da senha com PBKDF2).
// O repositório é público: sem a senha ninguém lê. A senha fica só no localStorage de cada aparelho.
const NOTES_PATH = "notas/notas.json";
const PASS_KEY = "vitrine.notas.senha";
const notes = { list: [], sha: null, salt: null, pass: localStorage.getItem(PASS_KEY) || "" };

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(pass, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 200000, hash: "SHA-256" }, base,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

async function encryptNotes(list, pass, salt) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(pass, salt);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(list)));
  return { v: 1, salt: b64(salt), iv: b64(iv), data: b64(data) };
}

async function decryptNotes(file, pass) {
  const key = await deriveKey(pass, unb64(file.salt));
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(file.iv) }, key, unb64(file.data));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch (_) {
    throw new Error("senha");
  }
}

async function ghApi(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    cache: "no-store", ...opts,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28",
      ...(opts.body ? { "Content-Type": "application/json" } : {}) },
  });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = (await res.json()).message || msg; } catch (_) { /* sem corpo */ }
    const err = new Error(`GitHub ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/** Lê o arquivo do GitHub: {file, sha} ou {file: null} se ainda não existe. */
async function fetchNotesFile() {
  try {
    const f = await ghApi(`/contents/${NOTES_PATH}?ref=${BRANCH}&t=${Date.now()}`);
    const bin = atob(f.content.replace(/\s/g, ""));
    return { file: JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)))), sha: f.sha };
  } catch (e) {
    if (e.status === 404) return { file: null, sha: null };
    throw e;
  }
}

function notesView(which, msg = "") {
  $("#notes-lock").classList.toggle("hidden", which !== "lock");
  $("#notes-body").classList.toggle("hidden", which !== "body");
  $("#notes-msg").classList.toggle("hidden", !msg || which === "lock");
  $("#notes-msg").innerHTML = which === "lock" ? "" : msg;
  $("#notes-lock-msg").textContent = which === "lock" ? msg : "";
}

function renderNotes() {
  $("#notes-list").innerHTML = notes.list.length ? notes.list.map((n) => `
    <li class="copy-row">
      <div class="copy-main">
        <span class="note-text">${esc(n.text)}</span>
        <span class="muted small">${esc(fmtFull(n.at))}</span>
      </div>
      <span class="note-btns">
        ${copyBtn(n.text, "Copiar nota")}
        <button type="button" class="small danger" data-del="${esc(n.id)}" aria-label="Apagar nota">${icon("trash")}<span>Apagar</span></button>
      </span>
    </li>`).join("") : `<li class="muted small">Nenhuma nota salva.</li>`;
}

async function loadNotes() {
  if (!repo || !token) return notesView("none", `Conecte o site ao GitHub em <a href="./#configurar">Configurar</a> para usar as notas.`);
  if (!notes.pass) return notesView("lock", "Escolha uma senha (na primeira vez ela cria as notas). Use a mesma no outro aparelho.");
  try {
    const { file, sha } = await fetchNotesFile();
    notes.sha = sha;
    notes.salt = file ? unb64(file.salt) : null;
    notes.list = file ? await decryptNotes(file, notes.pass) : [];
  } catch (e) {
    if (e.message === "senha") {
      localStorage.removeItem(PASS_KEY);
      notes.pass = "";
      return notesView("lock", "Senha errada. Digite a mesma senha usada no outro aparelho.");
    }
    return notesView("body", esc(e.message));
  }
  renderNotes();
  notesView("body");
}

/** Aplica uma mudança na lista mais nova do GitHub e grava (tenta de novo se outro aparelho gravou no meio). */
async function changeNotes(fn, what) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { file, sha } = await fetchNotesFile();
    const salt = file ? unb64(file.salt) : crypto.getRandomValues(new Uint8Array(16));
    const list = fn(file ? await decryptNotes(file, notes.pass) : []);
    const enc = await encryptNotes(list, notes.pass, salt);
    const content = b64(new TextEncoder().encode(JSON.stringify(enc, null, 1) + "\n"));
    try {
      const res = await ghApi(`/contents/${NOTES_PATH}`, { method: "PUT", body: JSON.stringify({
        message: `notas: ${what}`, content, branch: BRANCH, ...(sha ? { sha } : {}) }) });
      notes.sha = res.content.sha;
      notes.salt = salt;
      notes.list = list;
      renderNotes();
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
    }
  }
  throw new Error("Outro aparelho gravou ao mesmo tempo. Tente de novo.");
}

$("#notes-lock").addEventListener("submit", (e) => {
  e.preventDefault();
  notes.pass = $("#notes-pass").value;
  localStorage.setItem(PASS_KEY, notes.pass);
  $("#notes-pass").value = "";
  loadNotes();
});

$("#notes-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#notes-text").value.trim();
  if (!text) return;
  const btn = $("#notes-save");
  btn.disabled = true;
  try {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await changeNotes((list) => [{ id, text, at: new Date().toISOString() }, ...list], "nova nota");
    $("#notes-text").value = "";
    toast("Nota salva. Abra esta aba no outro aparelho para copiar.");
  } catch (err) {
    toast(err.message === "senha" ? "Senha errada para as notas que já existem." : err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$("#notes-list").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-del]");
  if (!b) return;
  b.disabled = true;
  try {
    await changeNotes((list) => list.filter((n) => n.id !== b.dataset.del), "nota apagada");
    toast("Nota apagada.");
  } catch (err) {
    b.disabled = false;
    toast(err.message, true);
  }
});

$("#notes-refresh").addEventListener("click", loadNotes);
$("#notes-forget").addEventListener("click", () => {
  localStorage.removeItem(PASS_KEY);
  notes.pass = "";
  notes.list = [];
  notesView("lock", "Digite a senha das notas.");
});
// Voltou para a aba (ex.: no celular depois de salvar no PC): busca as notas de novo
document.addEventListener("visibilitychange", () => { if (!document.hidden && notes.pass && token) loadNotes(); });

const actions = $("#link-actions");
if (actions && repo) actions.href = `https://github.com/${repo}/actions`;
renderPrefixes();
loadTodo();
loadNotes();
