"use strict";
// Barra do envio em andamento nas outras páginas (Cortes, Stories, Desempenho, Editor…): o que está subindo,
// quanto falta e um aviso quando termina. Na Fila quem desenha a barra é o app.js (renderDock).
(function () {
  if (BILI_OFF) return;
  const repo = localStorage.getItem("yt2bili.repo"), token = localStorage.getItem("yt2bili.token");
  if (!repo || !token) return;
  const el = document.createElement("div");
  el.id = "updock";
  el.className = "updock hidden";
  el.setAttribute("role", "region");
  el.setAttribute("aria-label", "Envio em andamento");
  document.body.appendChild(el);

  const QUEUE_MS = 30000, PROGRESS_MS = 8000;
  let items = [], progress = null, was = null, queueAt = 0, busy = false;
  const safe = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function read(path) {
    const res = await ghFetch(`https://api.github.com/repos/${repo}/contents/${path}${path.includes("?") ? "&" : "?"}t=${Date.now()}`, {
      cache: "no-store", headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    });
    if (!res.ok) throw new Error(res.status);
    const f = await res.json();
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob((f.content || "").replace(/\s/g, "")), (c) => c.charCodeAt(0))));
  }

  function draw() {
    const up = items.filter((i) => i.status === "uploading");
    document.body.classList.toggle("has-dock", up.length > 0);
    el.classList.toggle("hidden", !up.length);
    if (!up.length) { el.innerHTML = ""; return; }
    const i = up.find((x) => x.id === progress?.id) || up[0];
    const p = progress?.id === i.id ? progress : null;
    const next = items.filter((x) => x.status === "ready").length;
    const html = `<span class="up-spin" aria-hidden="true"></span>
      <a class="dock-main" href="./" title="Abrir a Fila"><b>${safe(i.title || i.yt?.title || "Enviando vídeo")}</b><span>${safe(p?.label || i.step || "Enviando")}${typeof p?.percent === "number" ? ` · ${Math.round(p.percent)}%` : ""}${next ? ` · ${next} na sequência` : ""}</span></a>`;
    if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; }
  }

  async function tick() {
    if (busy || document.visibilityState !== "visible") return;
    busy = true;
    try {
      if (Date.now() - queueAt >= QUEUE_MS) {
        items = (await read("queue/queue.json?ref=main")).items || [];
        queueAt = Date.now();
        const now = new Map(items.map((i) => [i.id, i]));
        for (const id of was || []) {
          const i = now.get(id);
          if (i?.status === "done") toast(`"${i.title || i.yt?.title}" está no Bilibili.`);
          else if (i?.status === "error") toast(`O envio de "${i.title || i.yt?.title}" falhou. Veja o motivo na Fila.`, true);
        }
        was = items.filter((i) => i.status === "uploading").map((i) => i.id);
      }
      progress = was?.length ? await read("progress.json?ref=status").catch(() => null) : null;
      draw();
    } catch (_) { /* sem internet ou sem acesso: tenta de novo na próxima volta */ }
    busy = false;
  }
  tick();
  setInterval(() => { if (was?.length || Date.now() - queueAt >= QUEUE_MS) tick(); }, PROGRESS_MS);
  document.addEventListener("visibilitychange", tick);
})();
