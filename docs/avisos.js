"use strict";
// Avisos no celular: liga a notificação neste aparelho e gera o código que vai no secret PUSH_DEVICE do GitHub.
// O código tem a chave que assina os avisos, por isso nunca é gravado no repositório (que é público).
// Aberto pelo menu Mais (mobile.js). Quem manda os avisos é worker/notify.py.

const PUSH_KEY = "vitrine.avisos";
const PUSH_PREFS = "data/avisos.json";
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const pushSaved = () => { try { return JSON.parse(localStorage.getItem(PUSH_KEY) || "null"); } catch (_) { return null; } };

async function pushApi(path, opts = {}) {
  const res = await fetch(`https://api.github.com/repos/${localStorage.getItem("yt2bili.repo")}${path}`, { cache: "no-store", ...opts,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${localStorage.getItem("yt2bili.token")}`, "X-GitHub-Api-Version": "2022-11-28" } });
  if (!res.ok) { const e = new Error(`GitHub ${res.status}`); e.status = res.status; throw e; }
  return res.status === 204 ? null : res.json();
}

/** Liga neste aparelho: chave nova, inscrição no serviço de push do navegador e o código para o secret. */
async function pushEnable() {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("O Android bloqueou os avisos deste site. Libere em Configurações do site > Notificações.");
  const reg = await navigator.serviceWorker.ready;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const pub = await crypto.subtle.exportKey("raw", pair.publicKey);
  const { d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  await (await reg.pushManager.getSubscription())?.unsubscribe();
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pub });
  const code = b64u(new TextEncoder().encode(JSON.stringify({ e: sub.endpoint, p: b64u(sub.getKey("p256dh")), a: b64u(sub.getKey("auth")), k: d })));
  localStorage.setItem(PUSH_KEY, JSON.stringify({ code, endpoint: sub.endpoint }));
}

async function pushOnlyErrors(value) {
  let sha, cur = {};
  try {
    const f = await pushApi(`/contents/${PUSH_PREFS}?ref=main&t=${Date.now()}`);
    sha = f.sha;
    cur = JSON.parse(atob(f.content.replace(/\s/g, "")));
  } catch (e) { if (e.status !== 404) throw e; }
  if (value === undefined) return !!cur.so_erros;
  await pushApi(`/contents/${PUSH_PREFS}`, { method: "PUT", body: JSON.stringify({ message: "avisos: preferência", branch: "main", ...(sha ? { sha } : {}),
    content: btoa(JSON.stringify({ ...cur, so_erros: value }, null, 2) + "\n") }) });
  return value;
}

async function pushSheet() {
  const repo = localStorage.getItem("yt2bili.repo");
  const say = (html) => M.sheet({ title: "Avisos no celular", sub: "Quando um vídeo é enviado, falha ou é recusado", html });
  if (!("PushManager" in window) || !("serviceWorker" in navigator)) { say(`<p class="ms-text">Este navegador não recebe avisos. No Android, abra pelo Chrome ou pelo aplicativo instalado.</p>`); return; }
  if (!repo || !localStorage.getItem("yt2bili.token")) { say(`<p class="ms-text">Configure o token primeiro, em Mais &gt; Configurar.</p>`); return; }
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  const saved = pushSaved();
  const on = !!sub && saved?.endpoint === sub.endpoint && Notification.permission === "granted";
  const html = on ? `<ol class="push-steps">
        <li><b>Copie o código deste aparelho</b><button type="button" class="ghost" data-v="copy" data-stay>${icon("copy")}Copiar código</button></li>
        <li><b>Cole no GitHub</b><small>Nome: <code>PUSH_DEVICE</code>. Em Secret, cole o código e salve. Só precisa fazer uma vez.</small>
          <a class="btn ghost" href="https://github.com/${uiEsc(repo)}/settings/secrets/actions/new" target="_blank" rel="noopener">${icon("external")}Abrir os secrets</a></li>
        <li><b>Confira se chega</b><small>Leva cerca de 1 minuto.</small><button type="button" class="ghost" data-v="test" data-stay>${icon("bell")}Mandar um teste</button></li></ol>
      <label class="inline push-err"><input type="checkbox" id="push-err" disabled> Avisar só quando der erro ou for recusado</label>
      <div class="ms-btns"><button type="button" class="ghost danger" data-v="off">Desligar neste aparelho</button></div>`
    : `<p class="ms-text">${saved ? "Os avisos pararam neste aparelho. Ative de novo e troque o código no GitHub." : "O celular avisa mesmo com o site fechado. Depois de ativar, você cola um código no GitHub uma vez só."}</p>
      <div class="ms-btns"><button type="button" class="primary" data-v="on" data-stay>${icon("bell")}Ativar neste aparelho</button></div>`;
  M.sheet({ title: "Avisos no celular", sub: on ? "Ligado neste aparelho" : "Quando um vídeo é enviado, falha ou é recusado", html, pick: async (v, b) => {
    try {
      if (v === "on") { b.disabled = true; await pushEnable(); await pushSheet(); }
      if (v === "copy") { await navigator.clipboard.writeText(pushSaved().code); toast("Código copiado. Agora cole no GitHub."); }
      if (v === "test") { await pushApi("/actions/workflows/testar-aviso.yml/dispatches", { method: "POST", body: JSON.stringify({ ref: "main" }) }); toast("Pedi o teste. O aviso chega em cerca de 1 minuto."); }
      if (v === "off") { await sub.unsubscribe(); localStorage.removeItem(PUSH_KEY); toast("Avisos desligados neste aparelho."); }
    } catch (e) { b.disabled = false; toast(e.status ? friendlyError(e.message).title : e.message, true); }
  } });
  const box = document.getElementById("push-err");
  if (!box) return;
  pushOnlyErrors().then((v) => { box.checked = v; box.disabled = false; }).catch(() => {});
  box.onchange = () => pushOnlyErrors(box.checked).then((v) => toast(v ? "Vou avisar só dos problemas." : "Vou avisar também dos envios que deram certo."))
    .catch((e) => { box.checked = !box.checked; toast(e.message, true); });
}
