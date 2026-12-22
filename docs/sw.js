// Service worker: permite instalar o site como aplicativo e abrir sem internet.
// Arquivos do site: busca na rede primeiro (para pegar atualizações) e usa o cache se estiver offline.
// Chamadas à API do GitHub e imagens externas nunca passam pelo cache.
const CACHE = "vitrine-v46";
const SHELL = [
  "./", "index.html", "app.js", "catalog.js", "recent.js", "suggest.js", "ytshorts.js", "style.css",
  "shorts.html", "shorts.js", "shorts.css",
  "stats.html", "stats.js", "plataformas.css",
  "copiar.html", "copiar.js", "copiar.css", "prefixos.js",
  "stories.html", "stories.js", "stories.css", "stories/modelo.png", "stories/modelo-novo.png",
  "thumbs.html", "thumbs.js", "thumbs.css", "thumbzh.js", "textzh.js",
  "ideias.html", "ideias.js", "ideias.css",
  "editor.html", "editor.js", "editor.css",
  "mobile.css", "celular.css", "ui.js", "mobile.js", "fila-celular.js", "cortes-celular.js", "avisos.js", "pwa.js", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && !new URL(req.url).search) { // com ?share_text=… (Compartilhar do Android) não guarda cópia
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match("./")))
  );
});

// Avisos no celular (worker/notify.py): mostra a notificação e, ao tocar, abre a fila
self.addEventListener("push", (event) => {
  let m = {};
  try { m = event.data.json(); } catch (_) { /* sem conteúdo */ }
  event.waitUntil(self.registration.showNotification(m.title || "Vitrine", {
    body: m.body || "", tag: m.tag || "vitrine", icon: "icons/icon-192.png", badge: "icons/icon-192.png", lang: "pt-BR",
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    const home = new URL("./", self.registration.scope).href;
    const open = list.find((c) => c.url.split(/[?#]/)[0].replace(/index\.html$/, "") === home);
    return open ? open.focus() : self.clients.openWindow(home);
  }));
});
