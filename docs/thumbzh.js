"use strict";
// Aba Thumb da tela "Revisar e subir": opção "Traduzida para chinês". Cria um pedido em thumbs/jobs.json
// (o mesmo da página Thumbs 中文, ligado ao vídeo por item_id), acompanha até ficar pronto e, ao salvar,
// a capa do envio passa a ser a imagem pronta (thumbs/out/<id>.png). Usa gh(), state e radio() do app.js.

const ZH_JOBS = "thumbs/jobs.json";
const zh = { jobs: [], sha: null, timer: null, itemId: null, sending: false };

function zhB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function zhUnb64(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
async function zhBlobB64(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function zhLoad() {
  try {
    const f = await gh(`/contents/${ZH_JOBS}?ref=${BRANCH}&t=${Date.now()}`);
    zh.jobs = JSON.parse(zhUnb64(f.content)).items || [];
    zh.sha = f.sha;
  } catch (e) {
    if (e.status !== 404) throw e;
    zh.jobs = []; zh.sha = "";
  }
}

async function zhMutate(fn, message) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await zhLoad();
    const data = { items: zh.jobs };
    fn(data);
    try {
      const body = { message, branch: BRANCH, content: zhB64(JSON.stringify(data, null, 2) + "\n") };
      if (zh.sha) body.sha = zh.sha;
      const res = await gh(`/contents/${ZH_JOBS}`, { method: "PUT", body: JSON.stringify(body) });
      zh.sha = res.content.sha;
      zh.jobs = data.items;
      return;
    } catch (e) {
      if (e.status !== 409 && e.status !== 422) throw e;
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  throw new Error("Conflito ao salvar. Tente de novo.");
}

/** Pedido mais recente deste vídeo. */
function zhJob() {
  const id = state.editing?.id;
  if (!id) return null;
  return [...zh.jobs].reverse().find((j) => j.item_id === id) || null;
}

/** Caminho da imagem em chinês pronta (ou null). Usado pelo app.js na prévia, no download e ao salvar. */
function zhCoverPath() {
  const j = zhJob();
  if (j?.result?.image) return j.result.image;
  const cur = state.editing?.cover || "";
  return cur.startsWith("thumbs/out/") ? cur : null;
}
function zhCoverUrl() {
  const p = zhCoverPath();
  if (!p) return "";
  const v = zhJob()?.result?.at || "";
  return `${repoFileUrl(p)}?v=${encodeURIComponent(v)}`;
}

function zhRender() {
  const box = document.getElementById("ed-zh-status");
  if (!box || !state.editing) return;
  const j = zhJob();
  const busy = j && (j.status === "new" || j.status === "working");
  const go = document.getElementById("ed-zh-go");
  go.disabled = busy || zh.sending;
  go.lastChild.textContent = j?.result || j?.status === "error" ? "Traduzir de novo automático (precisa da chave)" : "Traduzir automático (precisa da chave)";
  const build = document.getElementById("ed-zh-build");
  if (build) build.disabled = busy || zh.sending;
  const more = document.getElementById("ed-zh-more");
  more.classList.toggle("hidden", !j?.result);
  let html = "";
  if (zh.sending) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> Enviando o pedido…</p>`;
  else if (!j) html = "";
  else if (busy) html = `<p class="small"><span class="zh-spin">${icon("spinner")}</span> ${uiEsc(j.step || "Na fila")}… (pode fechar esta tela; continua sozinho)</p>`;
  else if (j.status === "question") {
    html = `<p class="small"><b>${uiEsc(j.question?.text || "Qual texto devo traduzir?")}</b></p>
      <p class="row wrap">${(j.question?.options || []).map((o) => `<button type="button" class="ghost small" data-zh-answer="${uiEsc(o)}">${uiEsc(o)}</button>`).join("")}</p>
      <p class="muted small">Ou escreva o texto em Opções e clique em Traduzir de novo.</p>`;
  } else if (j.status === "error") {
    html = errorHtml(j.error, j.log_url);
  }
  if (j?.result && !busy) {
    const a = j.analysis || {};
    const tr = j.result.choice >= 0 ? (a.translations || [])[j.result.choice] : null;
    html += `<div class="ed-zh-res">
      <img class="ed-zh-img" src="${uiEsc(zhCoverUrl())}" alt="Thumb em chinês">
      <p class="ed-zh-zh" lang="zh-CN">${uiEsc(j.result.lines.join(" "))}</p>
      ${tr ? `<p class="muted small">${uiEsc(tr.pinyin)}</p>
        <p class="small">${(tr.parts || []).map((p) => `<b lang="zh-CN">${uiEsc(p.zh)}</b> = ${uiEsc(p.meaning)}`).join(" · ")}</p>` : ""}
      ${a.why ? `<p class="small">${uiEsc(a.why)}</p>` : ""}
      ${j.result.check && !(j.result.check.text_ok && !j.result.check.old_text_left) ? `<p class="small th-warn">${icon("alert")} ${uiEsc(j.result.check.note)}</p>` : ""}
      <p class="muted small">Ela vira a capa quando você salvar ou aprovar.</p>
    </div>`;
  }
  box.innerHTML = html;
  if (radio("ed-cover") === "zh") syncEditorVisibility();
}

function zhPoll() {
  clearTimeout(zh.timer);
  const j = zhJob();
  if (!j || !(j.status === "new" || j.status === "working")) return;
  zh.timer = setTimeout(async () => {
    if (!state.editing || state.editing.id !== zh.itemId) return;
    try { await zhLoad(); } catch (_) { /* tenta na próxima */ }
    zhRender();
    zhPoll();
  }, 8000);
}

async function zhStart(extra = {}) {
  const it = state.editing;
  if (!it) return;
  if (state.coverReading) { toast("A imagem da thumb ainda está abrindo. Espere um instante e tente de novo.", true); return; }
  zh.sending = true; zhRender();
  try {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const job = {
      id, item_id: it.id, created_at: new Date().toISOString(), status: "new",
      target_text: document.getElementById("ed-zh-target").value.trim() || null,
      hint: document.getElementById("ed-zh-hint").value.trim() || null,
      editor: "auto", font: "noto", ...extra,
    };
    const vid = it.yt?.id || youtubeId(it.url);
    if (state.coverFile) {
      // imagem escolhida em "Enviar outra imagem" e ainda não salva: vai junto
      const ext = (state.coverFile.type.split("/")[1] || "jpg").replace("jpeg", "jpg");
      const path = `thumbs/in/${id}.${ext}`;
      await gh(`/contents/${path}`, { method: "PUT", body: JSON.stringify({
        message: `thumbs: imagem do pedido ${id}`, branch: BRANCH, content: await zhBlobB64(state.coverFile) }) });
      job.source = { type: "upload", path };
    } else if (it.cover && !["youtube", "none"].includes(it.cover) && !it.cover.startsWith("thumbs/out/")) {
      job.source = { type: "upload", path: it.cover };
    } else if (vid) {
      job.source = { type: "youtube", video_id: vid, url: it.url };
    } else {
      throw new Error("Não achei a thumb deste vídeo.");
    }
    await zhMutate((d) => { d.items.push(job); }, `thumbs: traduzir a thumb de ${it.id}`);
    toast(extra.analysis ? "Resposta recebida. A thumb em chinês fica pronta em 1 a 3 minutos." : "Pedido enviado. A thumb em chinês fica pronta em 1 a 3 minutos.");
    if (extra.analysis) document.getElementById("ed-zh-answer").value = "";
  } catch (e) {
    toast(e.message, true);
  } finally {
    zh.sending = false;
    zhRender();
    zhPoll();
  }
}


// ---------------------------------------------------------------- modo manual (sem chave da API)
// O site monta o pedido, a pessoa cola no app do Claude junto com a imagem e cola a resposta de volta.
// A resposta (textos, caixas em escala 0-1000 e tradução) vai no pedido como "analysis"; o workflow
// pula o Claude e só monta a imagem com o editor próprio.

/** Endereço da imagem que vai ser traduzida (para a pessoa salvar e anexar no app do Claude). */
function zhSourceUrl() {
  const it = state.editing;
  if (!it) return "";
  if (state.coverFile) return URL.createObjectURL(state.coverFile);
  if (it.cover && !["youtube", "none"].includes(it.cover) && !it.cover.startsWith("thumbs/out/")) return repoFileUrl(it.cover);
  const vid = it.yt?.id || youtubeId(it.url);
  return vid ? `https://i.ytimg.com/vi/${vid}/maxresdefault.jpg` : "";
}

function zhManualPrompt() {
  const target = document.getElementById("ed-zh-target").value.trim();
  const hint = document.getElementById("ed-zh-hint").value.trim();
  return `Você adapta textos de thumbnails brasileiras (videogames, YouTube) para chinês simplificado, para a Bilibili.
Regra final: TRADUZIR O TEXTO, NÃO REINVENTAR A THUMBNAIL. A imagem da thumbnail está anexada.

1. Identifique exatamente o texto que deve ser traduzido (${target ? `o usuário pediu este: "${target}"` : "a chamada principal da thumb"}).
2. Interprete a frase no contexto brasileiro e a intenção emocional (humor, surpresa, provocação, exagero, ironia...).
3. Escolha uma expressão natural para falantes nativos de chinês, com o mesmo impacto, em vez de tradução literal. Precisa funcionar como chamada curta de thumbnail da Bilibili.
4. Não traduza nomes próprios, nicks, logos, marcas, nomes de jogos, HUD/interface do jogo nem marcas d'água.
5. Respeite as linhas: cada linha visual traduzida recebe a sua parte da tradução, e a linha maior continua a maior. Ex.: "ESSE CARA É" / "MALUCO!" -> "这个人" / "太疯狂了！".
6. Use pontuação chinesa de largura total (！？，) quando a original tiver pontuação.
${hint ? `Preferência do usuário: "${hint}".\n` : ""}
Liste TODAS as linhas de texto visíveis da imagem, uma por item, em ordem de leitura, com a caixa justa nas letras em ESCALA DE 0 A 1000 (x0 e x1 em milésimos da largura, y0 e y1 em milésimos da altura; 0,0 é o canto de cima à esquerda). Marque translate=true só nas linhas que devem virar chinês.

Responda SÓ com um bloco JSON neste formato (explicações em português do Brasil):
{
  "blocks": [{"text": "texto como aparece", "box": [x0, y0, x1, y1], "angle": 0, "role": "chamada | nome_ou_marca | interface_do_jogo | outro", "translate": true, "dominant": true}],
  "source_phrase": "frase original traduzida",
  "emotion": "intenção em poucas palavras",
  "translations": [{"lines": ["uma linha em chinês por bloco com translate=true, na mesma ordem"], "pinyin": "...", "parts": [{"zh": "...", "meaning": "significado"}], "difference": "tom desta opção"}],
  "interpretation": "interpretação da frase",
  "why": "por que funciona na Bilibili",
  "style": {"fill": "#ffffff", "outline": "#000000", "shadow": true, "italic": false, "align": "center"}
}
Dê de 1 a 3 traduções; a primeira é a recomendada. "angle" é a inclinação da linha em graus (positivo = sobe para a direita).`;
}

/** Acha o JSON na resposta colada (pode vir com texto e cercas de código em volta). */
function parseClaudeJson(raw) {
  const txt = String(raw || "").replace(/```(?:json)?/gi, "");
  const a = txt.indexOf("{"), b = txt.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("Não achei o JSON na resposta. Copie a resposta inteira do Claude.");
  try { return JSON.parse(txt.slice(a, b + 1)); } catch (_) {
    throw new Error("A resposta colada está incompleta ou com erro. Copie de novo a resposta inteira.");
  }
}

async function zhCopyPrompt() {
  const text = zhManualPrompt();
  const box = document.getElementById("ed-zh-prompt");
  box.value = text;
  try {
    await navigator.clipboard.writeText(text);
    box.classList.add("hidden");
    toast("Pedido copiado. Anexe a thumb no app do Claude e cole o pedido.");
  } catch (_) {
    box.classList.remove("hidden");
    box.select();
    toast("Não consegui copiar sozinho: selecione o texto abaixo e copie.", true);
  }
}

async function zhBuildManual() {
  let a;
  try {
    a = parseClaudeJson(document.getElementById("ed-zh-answer").value);
    if (!Array.isArray(a.blocks) || !a.blocks.length) throw new Error("A resposta não tem a lista de textos (blocks).");
    if (!a.blocks.some((b) => b.translate)) throw new Error("A resposta não marcou nenhum texto para traduzir.");
    if (!Array.isArray(a.translations) || !a.translations[0]?.lines?.length) throw new Error("A resposta não tem a tradução (translations).");
  } catch (e) { toast(e.message, true); return; }
  a.coords = "norm1000";
  await zhStart({ analysis: a, manual: true });
}

/** Chamado pelo app.js ao abrir a tela de revisão. */
async function zhOnOpen(it) {
  zh.itemId = it.id;
  clearTimeout(zh.timer);
  document.getElementById("ed-zh-target").value = "";
  document.getElementById("ed-zh-hint").value = "";
  document.getElementById("ed-zh-answer").value = "";
  document.getElementById("ed-zh-prompt").classList.add("hidden");
  zhRender();
  try { await zhLoad(); } catch (_) { return; }
  if (state.editing?.id !== it.id) return;
  zhRender();
  zhPoll();
}

(function zhInit() {
  const go = document.getElementById("ed-zh-go");
  if (!go) return;
  go.addEventListener("click", () => zhStart());
  document.getElementById("ed-zh-copy").addEventListener("click", zhCopyPrompt);
  document.getElementById("ed-zh-build").addEventListener("click", zhBuildManual);
  document.getElementById("ed-zh-src").addEventListener("click", (ev) => {
    const url = zhSourceUrl();
    if (!url) { ev.preventDefault(); toast("Não achei a thumb deste vídeo.", true); return; }
    ev.currentTarget.href = url;
  });
  document.getElementById("ed-zh-status").addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-zh-answer]");
    if (b) { document.getElementById("ed-zh-target").value = b.dataset.zhAnswer; zhStart({ target_text: b.dataset.zhAnswer }); }
  });
  document.querySelectorAll('input[name="ed-cover"]').forEach((r) => r.addEventListener("change", zhRender));
})();
