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

const actions = $("#link-actions");
if (actions && repo) actions.href = `https://github.com/${repo}/actions`;
renderPrefixes();
renderTodo();
