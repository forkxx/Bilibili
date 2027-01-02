// Service worker: permite instalar o site como aplicativo, abre as páginas na hora e funciona sem internet.
// Arquivos do site: saem da cópia guardada, sem esperar a rede. Depois de abrir uma página, confere no servidor se
// algum arquivo mudou; se mudou, troca todos juntos, e a próxima página que abrir já vem na versão nova, sem aviso.
// Chamadas à API do GitHub e imagens externas nunca passam por aqui (os dados têm cópia própria: ghFetch, em ui.js).
const CACHE = "vitrine-v60";
const KEEP = [CACHE, "vitrine-dados"]; // "vitrine-dados": respostas do GitHub guardadas por ghFetch
const CHECK_MS = 60000; // no máximo uma conferência por minuto
const SHELL = [
  "./", "index.html", "pausa.js", "app.js", "fila-lista.js", "fila.css", "catalog.js", "recent.js", "suggest.js", "ytshorts.js", "style.css",
  "shorts.html", "shorts.js", "tocar.js", "shorts.css",
  "fonts/dejavu.woff2", "fonts/montserrat.woff2", "fonts/anton.woff2", "fonts/bangers.woff2", "fonts/luckiest.woff2",
  "stats.html", "stats.js", "canal.js", "canal.css", "plataformas.css",
  "copiar.html", "copiar.js", "copiar.css", "prefixos.js",
  "stories.html", "stories.js", "stories.css", "stories/modelo.webp", "stories/modelo-novo.webp",
  "thumbs.html", "thumbs.js", "thumbs.css", "thumbzh.js", "textzh.js",
  "ideias.html", "ideias.js", "ideias.css",
  "editor.html", "editor.js", "editor.css",
  "mobile.css", "celular.css", "ui.js", "mobile.js", "fila-celular.js", "cortes-celular.js", "cortes-ajustes.js", "cortes-tela.js", "avisos.js", "envio.js", "pwa.js", "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/icon.svg",
  "stories/icons/warcraft.png", "stories/icons/zeus.png", "stories/icons/mao.png", "stories/icons/elmo.png", "stories/icons/torre.png",
];

/** Baixa todos os arquivos passando pelo servidor; se um falhar, falha tudo, para nunca misturar duas versões. */
const fetchShell = () => Promise.all(SHELL.map(async (u) => {
  const res = await fetch(u, { cache: "no-cache" });
  if (!res.ok) throw new Error(`${u}: ${res.status}`);
  return [u, res];
}));

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const files = await fetchShell();
    const c = await caches.open(CACHE);
    await Promise.all(files.map(([u, res]) => c.put(u, res)));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !KEEP.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

let checkedAt = 0;
/** Procura arquivos novos. O servidor responde "não mudou" para quase todos, então custa pouco. */
async function checkUpdate() {
  if (Date.now() - checkedAt < CHECK_MS) return;
  checkedAt = Date.now();
  const files = await fetchShell();
  const c = await caches.open(CACHE);
  const mark = (r) => r?.headers.get("ETag") || r?.headers.get("Last-Modified");
  const changed = [];
  for (const [u, res] of files) if (mark(res) !== mark(await c.match(u))) changed.push([u, res]);
  if (!changed.length) return;
  await Promise.all(changed.map(([u, res]) => c.put(u, res)));
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  const nav = req.mode === "navigate";
  // ?share_text=…, ?url=… (dados para a página) não mudam o arquivo
  const kept = caches.open(CACHE).then((c) => c.match(req, { ignoreSearch: true }));
  event.respondWith(kept.then((r) => r || fetch(req).catch(async (e) => {
    const home = nav && await (await caches.open(CACHE)).match("./");
    if (home) return home;
    throw e;
  })));
  if (nav) event.waitUntil(kept.then(() => checkUpdate()).catch(() => { /* sem internet: confere na próxima */ }));
});

// Avisos no celular (worker/notify.py): mostra a notificação e, ao tocar, abre a fila
self.addEventListener("push", (event) => {
  let m = {};
  try { m = event.data.json(); } catch (_) { /* sem conteúdo */ }
  event.waitUntil(self.registration.showNotification(m.title || "Vitrine", {
    body: m.body || "", tag: m.tag || "vitrine", icon: "icons/icon-192.png", badge: "icons/icon-192.png", lang: "pt-BR",
    data: { url: m.url || "" },
  }));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const page = event.notification.data?.url; // página do aviso ("stats.html#acordaram"); sem ela, a tela inicial
  event.waitUntil(page ? self.clients.openWindow(new URL(page, self.registration.scope).href) : self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    const home = new URL("./", self.registration.scope).href;
    const open = list.find((c) => c.url.split(/[?#]/)[0].replace(/index\.html$/, "") === home);
    return open ? open.focus() : self.clients.openWindow(home);
  }));
});
