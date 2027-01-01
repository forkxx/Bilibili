"use strict";
// Pausa do envio para a Bilibili. Com `true`, a Fila, a Thumb em chinês e os botões de mandar para a Bilibili somem
// (tudo que tem data-bili; regra em style.css) e o site abre nos Cortes. Nada é apagado.
// Para voltar: `false` aqui e em BILIBILI_PAUSED (worker/due.py). Veja "Envio para a Bilibili pausado" no README.
const BILI_OFF = true;

if (BILI_OFF) {
  document.documentElement.classList.add("bili-off");
  // A tela inicial é a Fila: só a Configuração dela continua abrindo
  if (/\/(index\.html)?$/.test(location.pathname) && location.hash !== "#configurar") location.replace("shorts.html");
}
