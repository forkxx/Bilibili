"use strict";
// Prefixo do jogo no título, no formato que o público chinês da Bilibili busca.
// Usado pela Fila (app.js: tela de revisão e "já está na Bilibili") e pela página Copiar.
// Prefixo do jogo no formato que o público chinês busca: "WARCRAFT 3: Fulano vs. Ciclano" -> "【魔兽争霸3】Fulano vs. Ciclano".
// Mesmas regras de worker/game_prefix.py; mude os dois juntos.
const GAME_PREFIX_RULES = [
  [String.raw`warcraft\s*(?:3|iii)(?:\s*[:：-]?\s*(?:reforged|remastered|the\s+frozen\s+throne|tft))?|war\s*3|wc\s*3`, "【魔兽争霸3】", "Warcraft 3 / Reforged"],
  [String.raw`age\s+of\s+empires\s*(?:2|ii)(?:\s*[:：-]?\s*(?:de|definitive\s+edition|hd))?|aoe\s*(?:2|ii)(?:\s*[:：-]?\s*de)?`, "【帝国时代2】", "Age of Empires 2"],
  [String.raw`age\s+of\s+empires\s*(?:3|iii)(?:\s*[:：-]?\s*(?:de|definitive\s+edition))?|aoe\s*(?:3|iii)(?:\s*[:：-]?\s*de)?`, "【帝国时代3】", "Age of Empires 3"],
  [String.raw`age\s+of\s+empires\s*(?:4|iv)|aoe\s*(?:4|iv)`, "【帝国时代4】", "Age of Empires 4"],
  [String.raw`age\s+of\s+mythology(?:\s*[:：-]?\s*(?:retold|extended\s+edition))?|aom(?:\s*[:：-]?\s*retold)?`, "【神话时代】", "Age of Mythology / Retold"],
  [String.raw`(?:(?:the\s+)?lord\s+of\s+the\s+rings\s*[:：-]?\s*)?(?:the\s+)?battle\s+for\s+middle[\s-]*earth\s*(?:2|ii)|bfme\s*(?:2|ii)`, "【中土之战2】", "Batalha pela Terra-média 2 (BFME2)"],
  [String.raw`starcraft\s*(?:2|ii)|sc\s*2`, "【星际争霸2】", "StarCraft 2"],
  [String.raw`starcraft(?:\s*[:：-]?\s*(?:brood\s+war|remastered))?`, "【星际争霸】", "StarCraft / Brood War"],
  [String.raw`dota\s*2`, "【DOTA2】", "DOTA 2"],
  [String.raw`9\s+kings`, "【9 Kings】", "9 Kings"],
];
const GAME_PREFIXES = GAME_PREFIX_RULES.map(([pat, prefix]) => [
  new RegExp(String.raw`^\s*(?:[\[【]\s*(?:${pat})\s*[\]】]\s*[:：|｜-]?|(?:${pat})\s*[:：|｜]|(?:${pat})\s+-)\s*`, "i"), prefix]);

/** Título com o prefixo do jogo trocado pelo formato chinês (igual se não reconhecer o jogo). */
function gamePrefix(title) {
  const t = String(title || "");
  if (GAME_PREFIXES.some(([, p]) => t.trimStart().startsWith(p))) return t;
  for (const [rx, prefix] of GAME_PREFIXES) {
    const m = t.match(rx);
    if (m && t.slice(m[0].length).trim()) return prefix + t.slice(m[0].length);
  }
  return t;
}

/** Título sem o prefixo do jogo (antigo ou 【】), para reconhecer vídeos de antes e depois da troca. */
function stripGamePrefix(title) {
  const t = String(title || "").trimStart();
  for (const [, p] of GAME_PREFIXES) if (t.startsWith(p)) return t.slice(p.length).trimStart();
  for (const [rx] of GAME_PREFIXES) {
    const m = t.match(rx);
    if (m && t.slice(m[0].length).trim()) return t.slice(m[0].length);
  }
  return t;
}

// Botões do editor para pôr o jogo no começo do título (para vídeos que não têm "AGE OF EMPIRES 2:" etc. no título).
// [nome curto no botão, prefixo]; os prefixos são os mesmos de GAME_PREFIX_RULES.
const GAME_TAG_BUTTONS = [
  ["WC3", "【魔兽争霸3】"],
  ["AoE2", "【帝国时代2】"],
  ["AoM", "【神话时代】"],
  ["AoE3", "【帝国时代3】"],
  ["AoE4", "【帝国时代4】"],
  ["SC2", "【星际争霸2】"],
  ["BFME2", "【中土之战2】"],
];

/** Título com o prefixo do jogo trocado por `prefix` (tira o prefixo que já houver). Se já for esse, tira. */
function toggleGamePrefix(title, prefix) {
  const rest = stripGamePrefix(String(title || "")).trimStart();
  if (String(title || "").trimStart().startsWith(prefix)) return rest;
  return prefix + rest;
}

// ------------------------------------------------------------------ partidas da mesma série (J1, J2, J3)
const BILI_DUR_TOL = 15; // segundos de diferença aceitos entre a duração no YouTube e na Bilibili
const MATCH_NO = /(?<![\p{L}\p{N}_])(?:J|JOGO|GAME|PARTIDA)\s?(\d{1,2})(?![\p{L}\p{N}_])/iu;

/** Número da partida na série ("... J2 | ..." -> 2). Igual ao match_no de worker/game_prefix.py. */
function matchNo(title) {
  const m = String(title || "").match(MATCH_NO);
  return m ? Number(m[1]) : null;
}

/** É outra partida, apesar do título parecido? (duração diferente ou outro número J1/J2/J3) */
function otherMatch(titleA, durA, titleB, durB) {
  if (durA && durB && Math.abs(durA - durB) > BILI_DUR_TOL) return true;
  const a = matchNo(titleA), b = matchNo(titleB);
  return a !== null && b !== null && a !== b;
}

// ------------------------------------------------------------------ título em até 80 letras
const TITLE_MAX = 80;
const TITLE_DANGLING = /(?:\s+(?:de|da|do|das|dos|na|no|nas|nos|e|em|com|por|pra|para|contra|a|o|vs\.?)|[\s|｜,;:–-]+)$/iu;
const dropDangling = (t) => { let last; do { last = t; t = t.replace(TITLE_DANGLING, ""); } while (t !== last); return t; };

/** Encurta pelo fim (torneio, "replay PT-BR"...), palavra por palavra, sem perder o J1/J2/J3.
 * Devolve { title, cut } com o que saiu ("" se já cabia). Igual ao fit_title de worker/game_prefix.py. */
function fitTitle(title, max = TITLE_MAX) {
  const full = String(title || "").trim();
  if (full.length <= max) return { title: full, cut: "" };
  const m = full.match(MATCH_NO);
  const no = m ? m[0] : "";
  let body = full;
  if (m) body = (full.slice(0, m.index) + full.slice(m.index + no.length)).replace(/\s{2,}/g, " ").trim();
  const room = max - (no ? no.length + 1 : 0);
  const words = body.split(" ");
  let kept = body;
  while (words.length > 1 && kept.length > room) {
    const w = words.pop();
    if (/^#?\d{1,3}$/.test(w) && words.length > 1) words.pop(); // "Season 10", "Qualifier 3": o número sai com a palavra dele
    kept = dropDangling(words.join(" "));
  }
  kept = kept.slice(0, room);
  return { title: no ? `${kept} ${no}` : kept, cut: body.slice(kept.length).replace(/^[\s|｜,;:–-]+/, "").trim() };
}

/** Outras formas de fazer caber: sem o torneio, sem as raças ou o original cortado nas 80 letras. */
function titleOptions(title) {
  const full = String(title || "").trim();
  if (full.length <= TITLE_MAX) return [];
  const out = [["auto", "Encurtado", fitTitle(full).title]];
  const bar = full.search(/\s[|｜]\s/);
  const no = full.match(MATCH_NO)?.[0] || "";
  if (bar > 0) {
    const head = full.slice(0, bar).trim();
    out.push(["event", "Sem o torneio", fitTitle(no && !MATCH_NO.test(head) ? `${head} ${no}` : head).title]);
  }
  const noRace = full.replace(/\s*\([^()]{2,24}\)/g, "");
  if (noRace !== full) out.push(["race", "Sem as raças", fitTitle(noRace).title]);
  out.push(["raw", "Original cortado", full.slice(0, TITLE_MAX).trim()]);
  return out;
}
