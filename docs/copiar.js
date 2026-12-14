"use strict";
// Página Copiar: prefixos de jogo (de prefixos.js) e os títulos da conta que ainda estão com o prefixo antigo,
// cada um com botão de copiar. A lista de vídeos vem de data/bilibili.json (gravado pelo workflow).

const BRANCH = "main";
const BILI_LIST_PATH = "data/bilibili.json";
const $ = (s) => document.querySelector(s);
const repo = localStorage.getItem("yt2bili.repo") || "";
const token = localStorage.getItem("yt2bili.token") || "";

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    // Sem permissão de área de transferência (http, navegador antigo): copia pelo campo escondido
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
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

async function renderTodo() {
  const box = $("#todo-list");
  let data;
  try {
    data = await loadBiliList();
  } catch (e) {
    box.innerHTML = e.message === "no-repo"
      ? `<p class="muted small">Conecte o site ao GitHub em <a href="./#configurar">Configurar</a> para ver a lista.</p>`
      : `<p class="muted small">Não consegui ler a lista de vídeos da conta (${esc(e.message)}).</p>`;
    return;
  }
  const todo = (data.videos || []).map((v) => ({ ...v, novo: gamePrefix(v.title) })).filter((v) => v.novo !== v.title);
  $("#todo-h").textContent = todo.length ? `Títulos para trocar à mão (${todo.length})` : "Títulos para trocar à mão";
  if (!todo.length) {
    box.innerHTML = `<p class="muted small">${icon("check")} Todos os títulos da conta já estão com o prefixo novo.</p>`;
    return;
  }
  box.innerHTML = `<ol class="copy-list">${todo.map((v) => `
    <li class="copy-row">
      <div class="copy-main">
        <span class="copy-title">${esc(v.novo)}</span>
        <span class="muted small"><a href="https://www.bilibili.com/video/${esc(v.bv)}" target="_blank" rel="noopener">${esc(v.bv)}</a>
          · <button type="button" class="link copy-bv" data-copy="${esc(v.bv)}" aria-label="Copiar o BV ${esc(v.bv)}">copiar BV</button></span>
      </div>
      ${copyBtn(v.novo, "Copiar título")}
    </li>`).join("")}</ol>
    <p class="muted small">Lista lida em ${esc(fmtFull(data.checked_at))}.</p>`;
}

document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  await copyText(b.dataset.copy);
  toast(`Copiado: ${b.dataset.copy}`);
  if (b.classList.contains("copy-btn")) {
    b.classList.add("done");
    b.querySelector("span").textContent = "Copiado";
    setTimeout(() => { b.classList.remove("done"); b.querySelector("span").textContent = "Copiar"; }, 1800);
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
renderTodo();
loadNotes();
