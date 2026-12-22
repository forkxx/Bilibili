"use strict";
// Rodapé com o botão "Instalar como aplicativo" (PWA).
(function () {
  if ("serviceWorker" in navigator) {
    const sw = navigator.serviceWorker;
    const notice = () => toast("Tem uma versão nova do site.", { ms: 30000, action: { label: "Atualizar", fn: () => location.reload() } });
    const first = !sw.controller; // primeira visita: não há versão antiga na tela
    sw.addEventListener("controllerchange", () => { if (!first) notice(); });
    sw.addEventListener("message", (e) => { if (e.data === "vitrine:versao-nova") notice(); });
    sw.register("sw.js").then((reg) => {
      // Aplicativo que fica aberto por dias: procura versão nova quando a pessoa volta para ele
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); });
    }).catch((e) => console.warn("SW:", e));
  }

  const btn = document.getElementById("btn-install");
  const help = document.getElementById("install-help");
  if (!btn) return;

  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (ua.includes("Macintosh") && navigator.maxTouchPoints > 1);
  let deferred = null;

  function installed() {
    btn.textContent = "✓ Aplicativo instalado";
    btn.disabled = true;
    help.classList.add("hidden");
  }

  if (standalone) { installed(); return; }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferred = e;
    help.classList.add("hidden");
  });
  window.addEventListener("appinstalled", installed);

  btn.addEventListener("click", async () => {
    if (deferred) {
      deferred.prompt();
      const { outcome } = await deferred.userChoice;
      deferred = null;
      if (outcome === "accepted") installed();
      return;
    }
    help.textContent = isIOS
      ? "No iPhone/iPad: abra no Safari, toque em Compartilhar (□↑) e depois em “Adicionar à Tela de Início”."
      : "Seu navegador não ofereceu a instalação automática. No Chrome/Edge, use o menu ⋮ → “Instalar aplicativo” " +
        "(ou o ícone de instalar na barra de endereço). No Firefox para computador não há suporte.";
    help.classList.remove("hidden");
  });
})();
