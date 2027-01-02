# YouTube → Bilibili

Ferramenta pessoal para pegar vídeos do seu canal no YouTube e publicar na sua conta da Bilibili,
rodando **só no GitHub**:

- **Site (GitHub Pages)** em `docs/`: você cola os links, edita título, descrição, tags, categoria (分区),
  original/repost, thumb e agendamento, e aprova o envio.
- **GitHub Actions** (`.github/workflows/processar-fila.yml`): busca os dados no YouTube, baixa o vídeo na
  qualidade máxima (melhor vídeo + melhor áudio) com o **yt-dlp**, pega a thumb original em qualidade máxima
  (ou a que você enviou) e sobe para a Bilibili com o **biliup**.
- A fila fica em `queue/queue.json` no próprio repositório. O site edita esse arquivo pela API do GitHub
  e o workflow grava o progresso de volta.

```
Site (Pages) ──grava──▶ queue/queue.json ──dispara──▶ Actions: yt-dlp ▶ biliup ▶ Bilibili
     ▲                                                     │
     └──────────────── status / erros / BV ◀──────────────┘
```

## Envio para a Bilibili pausado

O envio para a Bilibili está **desligado por enquanto**. A Fila e a Thumb em chinês saíram dos menus, o site abre nos
Cortes e o workflow não busca, baixa nem envia nada da fila, nem o que estiver aprovado ou agendado. A fila, os enviados,
os secrets e os números continuam guardados. O que já está na Bilibili segue com a análise e as outras plataformas.

Para voltar:
1. `BILI_OFF = false` em `docs/pausa.js` (menus e telas);
2. `BILIBILI_PAUSED = False` em `worker/due.py` (envio);
3. em `docs/manifest.webmanifest`, recoloque o `share_target` e o atalho da Fila (estão no histórico do arquivo).

O resto deste README descreve o site com o envio ligado.

## Como funciona a fila

| Status | O que significa |
|---|---|
| Na espera | Link colado, mas nada começou. Fica na **Lista de espera** até você clicar em **Subir para a Bilibili** e aprovar |
| Buscando dados | Link adicionado; o Actions vai ler título, descrição, tags e thumb do YouTube |
| Rascunho | Dados preenchidos. Revise e clique em **Aprovar envio** |
| Aprovado | Na fila para enviar (agora ou no horário agendado) |
| Enviando | Baixando do YouTube / subindo para a Bilibili |
| Enviado | Pronto. Mostra o BV quando consegue descobrir |
| Erro | Mostra a mensagem e o link do log. **Tentar de novo** recoloca na fila |

Durante o envio o card mostra uma barra com o % do download e do upload, velocidade e tempo restante.
O progresso fica no arquivo `progress.json` da branch `status`, que o workflow sobrescreve sem guardar
histórico (não precisa mexer nela). O % do upload é estimado pelo tráfego de saída da máquina, porque o
biliup não informa o progresso; num runner self-hosted outros downloads/uploads do PC podem distorcer o número.

**Download travado:** às vezes o YouTube manda o vídeo para um servidor que só tem IPv6, que o runner do GitHub
não alcança ("Address family for hostname not supported" / "Network is unreachable"); isso conta como bloqueio
temporário e o vídeo tenta de novo sozinho em outra execução, como no bloqueio do YouTube. O download usa só IPv4 e para com erro se um pedaço do vídeo não baixar (antes ele pulava
pedaços para sempre quando o servidor de vídeo ficava inacessível). Se o yt-dlp ficar 15 minutos sem baixar nada
(linhas de "Retrying"/"Skipping fragment" não contam), o worker
interrompe e tenta de novo uma vez; se travar de novo, o vídeo vai para **Erro** com a mensagem, em vez de ficar
horas em "baixando do YouTube" (variável `YTDL_STALL_MIN` para mudar os minutos). E se uma execução morrer no meio
(cancelada ou no tempo limite do GitHub), a próxima destrava o vídeo: se parou no download, volta para a fila
sozinho (até 2 vezes); se parou no envio para a Bilibili, vira **Erro** para você conferir antes de reenviar.

**Colou, já revisa:** **Revisar e subir** (ou Ctrl+Enter no campo do link) põe o vídeo na lista e abre a revisão na hora;
**Pôr na espera** só guarda. Na revisão, o botão **Jogo** troca o prefixo do título e as tags de uma vez, a capa muda colando
(Ctrl+V), arrastando ou tocando nela, e Ctrl+Enter aprova e abre o próximo vídeo.

**Uma busca para tudo:** o campo no alto da lista (tecla `/`) procura na fila, nos enviados, na conta da Bilibili e nas
abas **Novos**, **Sugestões** e **Shorts** da direita. Busca, filtro, linhas abertas e rolagem continuam onde estavam ao
voltar de outra página ou recarregar (até 1 hora). Em **Enviados** dá para filtrar por jogo e situação e ver as views da
Bilibili; os recusados vêm primeiro, com o motivo.

**Fila leve:** `queue/queue.json` guarda só o que ainda está em andamento. Os enviados já resolvidos vão para `queue/sent.json`
(`worker/queue_store.py`, no começo de cada execução), então aprovar um vídeo grava poucos KB.

**Lista de espera:** todo link colado (e cada vídeo escolhido de uma playlist ou canal) entra primeiro na
**Lista de espera**, sem data marcada, e o workflow não mexe nele. Cada card tem **Subir para a Bilibili** e
**Remover** (com Desfazer). **Subir** abre a tela de informações (título já preenchido com o do YouTube); ao clicar
em **Aprovar e começar**, o vídeo sai da lista e o workflow busca os dados, baixa e sobe. **Salvar** guarda as
edições e deixa o vídeo esperando. Se quiser agendar a publicação, escolha a data na aba de publicação da mesma tela.

**Repetidos ficam de fora:** ao colar links, a Vitrine não adiciona vídeos que já foram enviados, que já estão
na lista de espera ou na fila, nem links colados duas vezes (a prévia mostra o motivo e o aviso diz quantos ficaram
de fora). Nas playlists e canais, o workflow também confere a lista de envios da sua conta da Bilibili (pelo link
do YouTube no campo fonte/descrição ou pelo título) e esses vídeos aparecem desmarcados com "já está na Bilibili".
Um link avulso que já existe na conta, mas não na Vitrine, vira um rascunho em **Precisam de atenção** com o BV e
não sobe sozinho; você pode **Remover** ou **Enviar mesmo assim**. A busca lê até 2000 envios
(variável `BILI_INDEX_PAGES`, páginas de 20).

**Vídeos que já estão na Bilibili (inclusive enviados por fora da Vitrine):** o workflow grava a lista de envios
da sua conta em `data/bilibili.json` (passo "Atualizar lista de vídeos da Bilibili", só com a biblioteca padrão do
Python). Ela é atualizada a cada 6 horas (variável `BILI_LIST_HOURS`), sempre que entra vídeo novo na fila e ao
clicar em **Processar agora**. Com ela o site reconhece, pelo link do YouTube (fonte/descrição) ou pelo título:
- ao colar links, o que já está na conta fica de fora ("já está na Bilibili (BV…)");
- na lista de espera, rascunhos e fila, o card mostra "Já está na sua conta da Bilibili" com o BV e o botão
  **Marcar como enviado** (vai para Enviados com o link do BV, sem subir de novo). No topo da lista de espera, um
  aviso conta quantos já estão lá e marca todos de uma vez. **Subir mesmo assim** continua possível.

**Dispensar avisos e remover da lista:** o aviso "vídeo(s) precisam de atenção" tem **Dispensar** (zera todos de uma vez),
e cada card com problema tem **Dispensar aviso**. A dispensa fica gravada na fila (vale em todos os aparelhos) e o aviso só volta
se aparecer um problema diferente naquele vídeo. O aviso "A última execução falhou" também pode ser dispensado (só neste navegador).
Qualquer vídeo que não esteja subindo agora, inclusive os já enviados, tem **Remover** no card e na seleção múltipla, com
confirmação e Desfazer. Remover só tira da lista do site: nada é apagado na Bilibili.

**Últimos vídeos do canal:** na aba **Novos** da tela inicial, uma lista mostra os vídeos mais recentes do seu canal
do YouTube (os 15 do feed RSS público do canal, sem chave de API) com a situação de cada um: **ainda não está na
Bilibili**, **Na espera**/status da fila, **Enviado** ou **já na Bilibili** (o mesmo reconhecimento pela lista da conta).
Nos que faltam, **Subir** põe na lista de espera e abre a tela de informações, e **Espera** só põe na lista; o botão
**Pôr os N que faltam na espera** faz isso com todos. Shorts e VODs de live não aparecem. O workflow grava a lista em
`data/youtube.json` (passo "Atualizar últimos vídeos do canal", `worker/yt_recent.py`) a cada execução quando entra
vídeo novo. O botão **Atualizar** da faixa busca a lista no YouTube na hora (workflow `atualizar-recentes.yml`, que
não espera a fila nem um envio em andamento), confere de novo na página de cada vídeo se ele foi live e tira da faixa
os Shorts e VODs de live em cerca de um minuto. O canal é descoberto pelos links `youtube.com/channel/UC...` das descrições dos seus vídeos; para fixar
outro, crie a variável `YOUTUBE_CHANNEL_ID` (o ID que começa com `UC`).

**Sugestões para a Bilibili:** na aba **Sugestões**, uma lista mostra os **50 vídeos do catálogo inteiro do
canal** (sem Shorts nem VODs de live) com mais chance de ir bem na Bilibili e que ainda não estão na fila nem na conta.
Cada vídeo tem a posição, uma nota de 0 a 100, até 3 motivos e os botões **Subir**/**Espera**/**Tirar**. **Tirar** grava o vídeo em `data/suggestions-hidden.json` e ele nunca mais volta nas sugestões (nem na atualização diária, nem no **Atualizar**); a lista anda e traz o próximo para continuar com 50. O aviso tem **Desfazer**. A nota junta:
views no YouTube (posição no canal), views por dia, curtidas e comentários por view (20% + 10% + 20%); o encaixe na
Bilibili (35%): o quanto o jogo e o formato (partida de campeonato x gameplay/ranked) rendem na sua Bilibili, pela
média de views dos vídeos já enviados (`stats/stats.json`), o quanto o jogo é popular por lá e jogadores conhecidos do
público chinês; e a duração (15%, o ideal é de 8 a 40 min). A lista traz vídeos com e sem thumb limpa (cada um tem o selo **thumb limpa** ou **texto na thumb**), e o filtro
**Todas / Thumb limpa / Com texto** escolhe quais ver: o workflow lê cada thumb com OCR (RapidOCR) e mede quanto da imagem é texto (limpa = até 5% da
área e até 12 letras; variáveis `SUGGEST_CLEAN_PCT` e `SUGGEST_CLEAN_CHARS`). Como thumbs limpas são raras entre os mais bem avaliados, o workflow continua lendo thumbs mais abaixo na lista até achar 60 limpas (`SUGGEST_CLEAN_MIN`, até 800 thumbs a mais, `SUGGEST_CLEAN_SCAN`); a leitura fica guardada por 30 dias. A lista fica em `data/suggestions.json`,
gravada pelo workflow `sugestoes.yml` (`worker/yt_suggest.py`) uma vez por dia e pelo botão **Atualizar** da faixa (leva
alguns minutos). Com o secret `YOUTUBE_API_KEY` o catálogo vem da YouTube Data API; sem ele, pelo yt-dlp.

**Shorts do YouTube:** a aba **Shorts** da tela inicial
lista os Shorts do seu canal que ainda não estão na Bilibili, do mais novo para o mais antigo ou por views. Cada um tem
**Subir**, **Espera** e **Tirar** (grava em `data/yt-shorts-hidden.json` e não volta mais), e **Pôr os N na espera** põe
os que estão na tela de uma vez. Os que já estão na fila ou na conta da Bilibili (pelo link, pelo título ou pelo título
com a duração, como nas sugestões) somem da seção. A lista fica em `data/yt-shorts.json`, gravada pelo workflow
`yt-shorts.yml` (`worker/yt_shorts.py`) uma vez por dia e pelo botão **Atualizar** da seção. Com `YOUTUBE_API_KEY` vem da
playlist automática de Shorts do canal; sem ela, da aba Shorts pelo yt-dlp.

A Bilibili **não tem um envio separado para vídeos curtos**: o vídeo vertical sobe pelo envio normal (mesmo 分区, tags e
agendamento) e o app mostra ele no feed vertical (竖屏 / Story Mode). Por isso o Short entra na mesma fila, marcado com o
selo **Short** (`"kind": "short"`), e o envio muda só duas coisas: o título vem sem `#shorts`/`#short` e, com a capa
"do YouTube", o workflow monta uma capa 16:9 com o quadro vertical no meio sobre ele mesmo desfocado (a Bilibili mostra
a capa em 16:9 na lista e na busca). Isso vale também para qualquer link `/shorts/` colado ou vídeo vertical de até 3 min.

Marcando **"Enviar automaticamente com os dados do YouTube"** ao adicionar, o vídeo pula a revisão.

**Agendamento:** a Bilibili aceita publicação agendada de 2 horas a 15 dias depois do envio.
- Entre 2h e 15 dias: o vídeo é enviado na hora e fica agendado na própria Bilibili.
- Mais de 15 dias: o workflow (que roda de hora em hora) espera e envia quando faltar menos de 15 dias.
- Menos de 2h: espera chegar o horário e publica direto (pode atrasar até ~1h por causa do intervalo do cron).

### Análise da Bilibili (审核)

Depois do envio, todo vídeo passa pela análise da Bilibili. A Vitrine consulta o Creator Center
(`member.bilibili.com`, com o mesmo login do envio) a cada execução, por até 7 dias, e mostra no card:
**Em análise**, **No ar**, **Aprovado na análise** (agendado), **Recusado na análise**, **Bloqueado** ou
**Falha no processamento**. Quando a Bilibili recusa, o card mostra o motivo em chinês com um link
**Traduzir**, uma explicação curta (capa, título, links de outras plataformas, direitos autorais…) e os
botões **Abrir no painel da Bilibili** e **Verificar de novo**. Vídeos recusados aparecem no grupo
**Precisam de atenção**. Se o vídeo não aparecer na lista da conta depois de 24 h, o card mostra
**Não encontrado na Bilibili**.

### Catálogo antigo (playlist ou canal inteiro, aos poucos)

Cole na caixa de adicionar o link de uma **playlist** ou do **canal** (`youtube.com/@seucanal`). Em vez de
entrar na fila, o link vai para a seção **Catálogo antigo**: o workflow lista os vídeos sem baixar nada
(no canal, as abas Vídeos e Lives, até 500 de cada; variável `CATALOG_MAX`) e, em 1 a 2 minutos, aparece a
lista para marcar. Escolha a ordem (mais antigos primeiro por padrão) e, se quiser, um perfil de tags. Vídeos com
menos de 3 min e os que já estão na fila ficam de fora. **Pôr na espera** coloca os marcados na **Lista de espera**,
na ordem escolhida e sem data; depois você sobe um por um, revisando cada um.

A execução de hora em hora só instala as ferramentas quando há algo para fazer agora; vídeos agendados para
daqui a mais de 15 dias não fazem o workflow rodar à toa.

## Prefixo do jogo no título

O público chinês busca pelo nome do jogo em chinês, e o formato nativo da Bilibili é 【】 no começo do título.
Por isso o site troca o prefixo do jogo sozinho na tela **Revisar e subir** (e o workflow faz o mesmo ao enviar),
mudando só o prefixo e mantendo o resto do título:

| No YouTube | Na Bilibili |
|---|---|
| WARCRAFT 3: / WARCRAFT 3 REFORGED: | 【魔兽争霸3】 |
| AGE OF EMPIRES 2: | 【帝国时代2】 |
| AGE OF MYTHOLOGY: / AGE OF MYTHOLOGY RETOLD: | 【神话时代】 |
| BFME2: | 【中土之战2】 |
| 9 KINGS: | 【9 Kings】 |

Também reconhece AoE3/AoE4, StarCraft 1 e 2 e DOTA 2. As regras ficam em `worker/game_prefix.py` e em
`GAME_PREFIX_RULES` no `docs/prefixos.js` (mude os dois juntos). A aba **Copiar** do site mostra, um por vez, os títulos que ainda estão com o prefixo antigo (lembra onde você parou) e esses prefixos com botão de copiar na Bilibili. Dá para apagar ou mudar o prefixo à mão no campo do título.
O reconhecimento de "já está na Bilibili" ignora o prefixo, então vídeos com o título antigo e o novo continuam batendo.

A aba **Copiar** também tem **Notas (PC ↔ celular)**: cole um texto no PC, salve e copie no celular. As notas ficam em
`notas/notas.json` criptografadas (AES-GCM, chave tirada da sua senha); a senha fica só no navegador de cada aparelho,
então, mesmo com o repositório público, ninguém lê sem ela. Se esquecer a senha, apague `notas/notas.json` e comece de novo.

Para trocar os títulos que já estão na conta, rode o workflow **Trocar prefixos dos títulos** (Actions → Run workflow).
Com **Só simular** marcado ele só lista o que mudaria no resumo da execução; desmarcado, edita cada vídeo (só o
título; cada edição passa por uma nova análise da Bilibili) e atualiza `data/bilibili.json`.

## Configuração (uma vez só)

### 1. Ativar o site

1. No repositório: **Settings → Pages → Build and deployment → Source: Deploy from a branch**.
2. Branch `main`, pasta **`/docs`** → Save.
3. Em alguns minutos o site fica em `https://forkxx.github.io/Bilibili/`.

### 2. Criar o token que o site usa (é a sua "senha")

1. Acesse <https://github.com/settings/personal-access-tokens/new> (token *fine-grained*).
2. **Repository access → Only select repositories →** `forkxx/bilibili`.
3. **Permissions → Repository permissions:**
   - **Contents:** Read and write
   - **Actions:** Read and write
4. Gere o token, abra o site, clique em **Configurar** e cole. Ele fica salvo só naquele navegador.

Sem o token ninguém consegue ver ou mudar nada pelo site, mas lembre que, **se o repositório for público,
qualquer pessoa pode ler `queue/queue.json`** (títulos, descrições e datas agendadas) e as thumbs enviadas.
Os secrets abaixo continuam protegidos mesmo em repositório público. Se quiser a fila privada, deixe o
repositório privado; nesse caso o GitHub Pages exige plano pago (GitHub Pro) e o Actions passa a ter
limite de 2.000 minutos/mês no plano grátis.

### 3. Login da Bilibili (secret)

Recomendado: gerar o `cookies.json` do biliup no seu computador, escaneando um QR code com o app da Bilibili.

```bash
pip install biliup==1.2.9
biliup login          # escolha "扫码登录" (QR code) e escaneie com o app da Bilibili
```

Isso cria um arquivo `cookies.json` na pasta atual. Depois:

1. **Settings → Secrets and variables → Actions → New repository secret**
2. Nome: `BILIBILI_COOKIES_JSON`, valor: o conteúdo inteiro do `cookies.json`.
3. Apague o `cookies.json` do computador (ou guarde em lugar seguro). **Nunca faça commit dele.**

Alternativa sem instalar nada: no navegador logado em bilibili.com, abra as ferramentas de desenvolvedor
(F12) → Application/Armazenamento → Cookies → `https://www.bilibili.com` e copie os valores de
`SESSDATA` e `bili_jct` para os secrets `BILIBILI_SESSDATA` e `BILIBILI_BILI_JCT`.
Esse modo é menos testado; se der erro de login, use o `cookies.json`.

O login vence depois de alguns meses (ou se você sair da conta em todos os dispositivos). Quando aparecer
erro de login no site, repita este passo.

### 4. Cookies do YouTube (provavelmente necessário)

O YouTube costuma bloquear downloads vindos de servidores (como os do GitHub) com o erro
*"Sign in to confirm you're not a bot"*. Para contornar, o yt-dlp usa os cookies de uma conta do YouTube:

1. Instale uma extensão que exporte cookies no formato **Netscape / cookies.txt**
   (por exemplo, "Get cookies.txt LOCALLY").
2. Abra uma **janela anônima**, entre no YouTube com sua conta, exporte os cookies de `youtube.com`
   e **feche a janela anônima** (isso evita que o YouTube troque os cookies e invalide a cópia).
3. Crie o secret `YOUTUBE_COOKIES` com o conteúdo do arquivo.

Quando o YouTube invalida os cookies (ele troca os cookies da conta de tempos em tempos), o yt-dlp avisa
"cookies are no longer valid" e o card do vídeo bloqueado mostra "Os cookies do YouTube venceram". Aí é só
repetir os passos acima e atualizar o secret.

Mesmo com cookies o YouTube pode continuar bloqueando de vez em quando (erros como
`HTTP Error 429`, `403 Forbidden` ou `Failed to extract any player response`). Isso é bloqueio do IP do
servidor do GitHub, não problema do vídeo. O worker já tenta sem cookies e com outros clientes do YouTube e,
se ainda assim for bloqueado, deixa o vídeo esperando e tenta de novo sozinho cerca de 40 min depois
(normalmente numa máquina com outro IP), até 6 vezes, antes de marcar erro. Como o cron do GitHub costuma
passar horas sem rodar, o "Processar fila" deixa agendado o workflow **Retentar fila**, que espera o horário
e dispara a nova tentativa. Se isso virar rotina, use o
plano B abaixo.

### 5. Testar

Adicione um link no site. Em ~1 minuto o status muda para **Rascunho** (acompanhe em **Execuções**).
Revise, aprove e aguarde o envio.

## Cortes para Shorts

A página **Cortes p/ Shorts** (`docs/shorts.html`, link no topo do site) sugere trechos dos vídeos longos
para virar Shorts e gera o vídeo vertical 9:16 pronto para postar.

1. Cole o link do vídeo (ou escolha um da fila) e clique em **Analisar**.
2. O workflow **Cortes para Shorts** (`.github/workflows/shorts.yml`) baixa só o áudio e pontua cada segundo
   do vídeo com até quatro sinais:
   - **Mais assistidos:** o gráfico de "momentos mais revistos" do YouTube (só existe em vídeos com views
     suficientes; sem ele, os outros sinais ganham mais peso);
   - **Áudio:** volume alto e subidas bruscas (batalhas, gritos, narração empolgada);
   - **Transcrição:** feita com o Whisper (`faster-whisper`) na própria CPU do runner, sem chave de API.
     Conta ritmo da fala e reações como "que isso", "não acredito", "inacreditável". Cada expressão vale menos quanto
     mais você a repete nas suas lives, e "vamos" não conta (lista em `worker/shortspick.py`).
   - **Chat da live:** quando o vídeo foi uma live no YouTube com o chat salvo, o worker baixa o replay do
     chat e conta mensagens por segundo e reações ("KKKK", "GG", "!!!", 😂, 🔥). Super Chats contam mais.
     Como o chat reage alguns segundos depois do lance, o sinal é adiantado 6 s (variável `CHAT_DELAY_SEC`).
     O corte mostra o motivo ("Chat: 84 mensagens em 10 s · “kkk”, “gg”") e o gráfico ganha uma linha rosa
     com o chat. Lives com menos de 50 mensagens ignoram o chat. Download do chat limitado a 20 min
     (`CHAT_TIMEOUT_MIN`). Vídeos enviados (não lives) e VODs da Twitch/Kick não têm chat no YouTube.
   Cada corte tem o tamanho da sua história: começa na frase que prepara o momento e termina quando o assunto fecha,
   dentro da duração mínima e máxima. A quantidade não é fixa: entram os trechos com nota 60 ou mais, de 2 (live fraca) a 15.
3. O site mostra os melhores trechos com uma imagem do momento, nota, motivos, a fala transcrita e um gráfico do vídeo
   inteiro. A prévia toca o trecho já no enquadramento vertical escolhido.
4. Ajuste início/fim e o formato, e clique em **Gerar**. No editor, a prévia e os botões ficam sempre à vista, e as opções se dividem em
   **Trecho**, **Câmera**, **Legenda** e **Tamanho**. Em **Trecho**, dá para cortar tocando na primeira e na última palavra. Enquadramentos:
   - **Tela cheia + câmera em cima** (padrão quando o vídeo tem webcam): a sua câmera em cima e o
     gameplay em tela cheia embaixo, como os clipes da Twitch. Na análise, o worker procura a webcam
     (rosto parado no mesmo lugar + a moldura ao redor) e recorta só o conteúdo dela, sem a moldura.
     O site pergunta **É esta a sua câmera?** com o recorte: **Sim** confirma e ensina a achar nos próximos vídeos (o worker
     procura o mesmo fundo da webcam), **Não** mostra o próximo recorte provável. Se nenhum servir, arraste sobre o frame
     no editor. A área vale para todos os cortes do vídeo.
   - **Tela cheia**: corta as laterais (padrão quando não há webcam).
   - **Vídeo inteiro com fundo desfocado**: bom quando a ação está espalhada pela tela.

   **Área que aparece** (o que se vê do vídeo horizontal no vertical), em três modos:
   - **Fixo:** arraste a moldura rosa sobre o frame do vídeo (ou use o controle de posição).
   - **Segue a ação:** na hora de gerar, o worker mede onde há movimento na tela (sem contar a área da câmera)
     e o corte acompanha. Para não tremer, só muda de lugar quando a ação fica mais de 1 s longe e desliza em
     ~0,7 s. Sem movimento claro, fica na posição da moldura. O corte pronto diz quantas vezes mudou de posição.
   - **Por pontos:** escolha um momento na linha do tempo do corte e arraste a moldura; cada ajuste vira um
     ponto, e entre os pontos o corte desliza sozinho. A prévia mostra a posição no momento escolhido.

   **Legenda:** nove estilos: **Clássica** (branca com contorno), **Colorida** (toda na cor), **Destaque** (a palavra falada
   fica colorida), **Marcador** (caixa colorida na palavra falada), **Caixa** (o texto todo numa caixa), **Salto** (uma palavra
   por vez, grande), **Digitada** (as palavras aparecem conforme a fala), **Neon** (brilho colorido) e **Filme** (faixa escura).
   Dá para escolher sete cores ou qualquer outra, cinco letras, três tamanhos, maiúsculas ou não e a altura (automática, em
   cima, no meio ou embaixo). As letras ficam em `worker/fonts` (vídeo) e `docs/fonts` (prévia).
   A posição automática fica abaixo do placar do jogo, e a segunda linha entra embaixo da primeira. Em **Texto da legenda**
   dá para ouvir e corrigir cada frase antes de gerar; apague a frase para tirá-la.

   **Título:** com o secret `ANTHROPIC_API_KEY` (o mesmo dos títulos em chinês), cada corte vem com três opções curtas. A
   escolhida vai para o texto do post e, se você marcar, aparece na tela nos 3 primeiros segundos. Em cortes antigos, use
   **Sugerir títulos**. Sem o secret, o título é a frase mais forte do trecho.

   **Usar este estilo nos próximos cortes** guarda enquadramento, legenda, formatos e título na tela como padrão, e já
   aplica aos cortes que faltam revisar.

   **O que o app cobre:** embaixo da prévia, escolha TikTok, Reels ou Shorts para ver, listradas em vermelho,
   as áreas que os botões e textos do app cobrem (valores aproximados dos guias de "zona segura"). Se a
   legenda cair embaixo do nome e da descrição, aparece um aviso com o botão **Subir a legenda**.

   **Tamanhos:** marque quais gerar de uma vez: **9:16** (TikTok, Reels, Shorts, Kwai), **4:5** e **1:1**
   (feed do Instagram e Facebook) e **16:9** (o vídeo inteiro na horizontal, com a legenda se estiver ligada). Os
   formatos verticais usam o mesmo enquadramento. Cada formato ganha o seu botão de download.
5. Em poucos minutos o MP4 (1080×1920, legenda queimada opcional, volume em −14 LUFS, o nível das redes) aparece com o
   botão **Baixar**. O corte pronto abre para assistir, e a chave **Editado** / **Original** troca o vídeo e o que é baixado
   (o original é o mesmo trecho na horizontal, sem recorte nem legenda). **Editar** volta às opções.
   Os arquivos ficam na release `shorts` do repositório (Releases), que pode ser limpa quando quiser.

**Nomes e estilo**, na linha de botões do topo, guarda os nomes das suas lives (jogos, heróis, jogadores), que a
transcrição passa a reconhecer. Um nome corrigido no texto da legenda entra na lista, e o erro vira uma correção automática.

**A nota aprende com você:** cada corte salvo, aprovado ou descartado muda a nota dos outros conforme o que eles têm em comum
(reação, voz alta, conversa sem reação, corte curto…), e o corte mostra quanto e por quê. A conta está em
`worker/shortspick.py`, com uma cópia em `docs/cortes-ajustes.js`. Tudo isso fica em `prefs`, em `shorts/jobs.json`.

Um vídeo de 1 hora leva uns 15 a 25 minutos para analisar. Usa o mesmo secret `YOUTUBE_COOKIES`.
Variáveis opcionais: `WHISPER_MODEL` (`small` por padrão; `base` é mais rápido, `medium` mais preciso)
e `WHISPER_LANGUAGE` (`pt` por padrão). A transcrição fica salva em `shorts/transcripts/` e, como a fila,
é pública se o repositório for público.

### VODs da Twitch

Cole o link de um VOD (`https://www.twitch.tv/videos/123456789`) no mesmo campo. Links de canal ou de clipe
não servem: tem que ser o VOD. O VOD precisa estar público (não só para inscritos) e ainda existir: a Twitch
apaga os VODs depois de alguns dias (de 7 a 60, conforme o tipo de conta). Se quiser guardar, transforme o VOD
em destaque na Twitch.

- A live inteira é transcrita, em blocos de 10 minutos, dos mais animados para os menos (uma live de 6 horas leva cerca de
  1 hora). Entre um bloco e outro, os cortes que você aprovou são gerados. Se o tempo do runner estiver acabando, a análise
  segue com os blocos já lidos, e um corte aprovado fora deles é transcrito na hora de gerar o vídeo. Depois de 2h30 de
  execução, o próximo vídeo da fila fica para a execução seguinte.
- Não há gráfico de "mais assistidos" na Twitch, e o chat do VOD não é baixado (a Twitch bloqueia o download
  automático dele). No lugar, dá para usar os **clipes que o público fez** do VOD como sinal extra, pela API
  oficial da Twitch: crie um app em [dev.twitch.tv/console](https://dev.twitch.tv/console/apps) (categoria
  qualquer, URL de redirecionamento `http://localhost`) e salve o Client ID e um Client Secret nos secrets
  `TWITCH_CLIENT_ID` e `TWITCH_CLIENT_SECRET`. Sem eles, a análise usa só o áudio e a transcrição.
- A prévia do corte no site abre o player da Twitch no começo do trecho (ele não para sozinho no fim).

**Analisar sozinho os VODs novos:** em **Twitch**, na linha de botões da página de cortes, escreva o seu
canal, diga por quantos dias a Twitch guarda os seus VODs (7 no padrão, 14 para Afiliados, 60 para Parceiros) e
ligue **Analisar sozinho**. A cada execução do workflow (no mínimo de hora em hora) o passo
`worker/twitch_watch.py` pergunta à API da Twitch se há VOD novo e o coloca na lista com as opções de
"Analisar um vídeo". Precisa dos secrets `TWITCH_CLIENT_ID` e `TWITCH_CLIENT_SECRET` (acima). Ao ligar, só
entram VODs dos últimos 3 dias. Uma live que ainda está no ar espera terminar. VODs com menos de 10 minutos
ou só para inscritos ficam de fora. Cada vídeo da Twitch mostra em quantos dias o VOD some, porque depois
disso não dá mais para gerar cortes novos dele (os que já estão prontos continuam).

### Acervo do YouTube

Em **Acervo**, na linha de botões, fica ligado o passo `worker/acervo.py`: um vídeo antigo por dia entra sozinho na análise e
rende até 3 cortes. Vêm primeiro os que voltaram a crescer e depois os mais vistos, de 3 minutos a 2 horas. Ele só entra com a
fila de análise vazia (o VOD da Twitch some, o acervo não) e espera enquanto houver 2 vídeos do acervo sem revisar. **Trazer um
agora** pula a espera de um dia; **Desligar** para tudo. O gráfico de "mais assistidos" do YouTube entra na nota quando o vídeo
tem um; os vídeos deste canal testados em janeiro de 2027 não tinham, então os picos vêm do áudio, da fala e do chat.

### Aprovar vários cortes de uma vez

No computador os vídeos ficam numa coluna e os cortes do vídeo escolhido ao lado. Marque os cortes pelas caixinhas, ou
escolha uma nota e clique em **Marcar nota**, e use **Gerar os N** ou **Descartar**: tudo vai numa gravação só.

### Abas, busca e fila de geração

As abas **Revisar**, **Salvos**, **Prontos** e **Descartados** separam os cortes de todas as lives. Em Descartados, **Restaurar**
devolve o corte para a revisão. **Buscar pelo que você falou** procura nas transcrições de todas as lives analisadas: dá para
ouvir o momento e criar um corte dali. Tocar no gráfico de uma live faz o mesmo.

Enquanto há cortes gerando, o topo mostra a fila, a posição e o tempo previsto (`GEN_MIN` em `docs/cortes-tela.js`), e um aviso
aparece na página quando um corte fica pronto. Mudanças ainda não gravadas ficam guardadas no aparelho (`vitrine.cortesEdicoes`,
no `localStorage`) até você salvar ou desfazer. As telas estão em `docs/cortes-tela.js` e, no celular, em `docs/cortes-celular.js`.

### Tocar os cortes em sequência (salvar ou descartar)

**Tocar os N cortes**, no topo da página, toca um depois do outro todos os cortes que faltam revisar (também há o
botão em cada vídeo, no Top 10 e nos salvos). Com o corte tocando, arraste o cartão para a direita para **Salvar** ou para a
esquerda para **Descartar**, ou use os botões ou as setas do teclado; o próximo começa na hora. O corte repete até
você decidir; marque **Passar sozinho no fim** para seguir sem decidir. A fala acompanha o vídeo, o topo mostra quanto falta, e há uma
pausa entre uma live e outra. **Voltar** reabre o anterior, e repetir a mesma escolha desfaz.

Ao lado, uma miniatura mostra como o corte vai ficar na vertical, com a câmera e a legenda no lugar. **+5 s antes** e **+5 s
depois** esticam o corte sem sair dali. Depois de descartar, um toque opcional diz o motivo: **Sem graça** e **Só conversa**
pesam mais na nota; **Começou no meio** e **Acabou antes** fazem os próximos cortes nascerem com mais folga.

Os salvos ficam na aba **Salvos**, para editar e gerar quando quiser (**Gerar os N salvos** faz todos).
Salvar não gera o vídeo: o VOD precisa continuar na Twitch até você gerar, e a lista mostra quantos dias faltam. No
`shorts/jobs.json` o corte salvo continua `suggested`, com `saved_at`. As escolhas são gravadas em lotes, sem ligar o servidor.

## Editor de vídeos

A página **Editor** (`docs/editor.html`, em **Criar** no menu) recebe as gravações brutas, sugere a edição e gera
o vídeo **1080p horizontal (16:9)** e os **Shorts/Reels verticais (9:16)**.

1. Crie um projeto e escolha (ou arraste) os vídeos brutos. Eles sobem em pedaços de 16 MB pela API do GitHub,
   direto do navegador (a página precisa ficar aberta até terminar; se parar, escolha o mesmo arquivo de novo e
   o envio continua de onde parou). Arquivo muito grande? Cole um link do Google Drive, YouTube não listado,
   VOD da Twitch ou MP4 direto, e o GitHub baixa de lá.
2. O workflow **Editor de vídeos** (`.github/workflows/editor.yml`, `worker/editor.py`) junta os pedaços, guarda o
   original na release `editor` e, numa passada só do ffmpeg, faz uma prévia leve (480p) e mede a cada 0,5 s o
   volume do áudio, a mudança na imagem (batalha, câmera andando) e as telas paradas por 4 s ou mais
   (carregamento, menu, pausa). Uma hora de gravação leva uns 10 a 20 minutos.
3. A sugestão é montada no próprio navegador a partir dessas medições (mudar uma opção é instantâneo):
   - **Vídeo 16:9:** corta telas paradas e trechos sem som e sem ação; se escolher **~8**, **~12** ou **~20 min**,
     tira os trechos mais calmos até caber. **Gancho** abre o vídeo com o lance mais forte (8 s).
   - **Shorts/Reels:** os trechos de 30, 45 ou 60 s com mais ação, sem repetir. Enquadramento **Tela inteira +
     fundo** (o jogo inteiro no meio, com o próprio vídeo desfocado atrás, bom para RTS porque aparece o mapa
     todo; tem posição e zoom) ou **Recorte vertical** (uma faixa da tela, com a posição escolhida).
   - O mapa "Como cada bruto foi usado" mostra o que entrou, o que foi cortado e por quê.
4. Ajuste à vontade: início e fim de cada trecho, ordem, ligar/desligar, apagar, adicionar trecho ou Short. A
   prévia toca a edição inteira em sequência (ou o Short no formato vertical). As mudanças salvam sozinhas.
   No computador a prévia e o **Gerar vídeos** ficam parados à esquerda enquanto os trechos rolam à direita.
5. **Gerar vídeos** monta o 16:9 em 1920×1080 (H.264, CRF 18, 30 ou 60 fps conforme os brutos) e cada Short em
   1080×1920. Cada vídeo pronto tem **Baixar MP4** e **Mandar para a fila da Bilibili**: entra na lista de espera
   da Fila (os verticais com o selo Short e a capa 16:9 montada sozinha) e sobe como qualquer outro vídeo.

Limites: o runner do GitHub tem uns 14 GB livres de disco e 6 horas por execução; para gravações muito longas ou
pesadas, use o runner no seu PC (`RUNNER_LABEL`, veja acima). Como o repositório é público, os brutos, as prévias e
os vídeos prontos ficam visíveis na página de Releases; excluir o projeto apaga todos. Os originais de projetos
parados há 30 dias são apagados sozinhos (variável `EDITOR_KEEP_RAW_DAYS`); a prévia e os vídeos prontos ficam.
Variáveis opcionais: `EDITOR_CRF` (18) e `EDITOR_PRESET` (`fast`).

**Apagar vídeos guardados:** cada vídeo pronto do editor tem um botão de lixeira, e cada bruto tem **Remover**. Na tela
inicial do Editor, **Arquivos guardados no GitHub** lista tudo o que está nas releases `editor` e `shorts` (Cortes p/ Shorts),
agrupado por projeto, com o tamanho de cada arquivo, e deixa apagar um por um ou **Apagar todos** do grupo. O site tira os links
apagados dos projetos e dos cortes (o corte volta para "sugerido") e avisa se algum vídeo da fila que ainda não subiu depende do
arquivo. Na página de Cortes, o menu **Mais → Apagar arquivos** abre essa lista. Nada é apagado na Bilibili.

## Outras plataformas: Dailymotion e Facebook

O mesmo vídeo que vai para a Bilibili pode subir também na sua **Página do Facebook**. No editor, aba
**Publicação**, marque **Postar também na Página do Facebook** (a escolha fica lembrada para os próximos).
O arquivo já baixado é reaproveitado, com o título, a descrição e as tags originais do YouTube. Se o vídeo
estiver agendado, o Facebook recebe o vídeo no horário marcado (o workflow roda de hora em hora). Para um
vídeo que já está na Bilibili, use **Postar no Facebook** no card: só o Facebook recebe, a Bilibili não é
reenviada. O envio para o Dailymotion continua no worker, mas não tem mais botão no site.

Cada plataforma aparece no card com o próprio selo (aguardando, enviando, publicado, erro) e o link.
Uma falha numa plataforma não afeta as outras e tem o próprio botão **Tentar de novo**.

### Dailymotion

1. Entre em <https://www.dailymotion.com/partner/api-keys/> com a conta dona do canal.
2. **Create API key → Private API key**, marque o seu canal e a permissão de gerenciar vídeos.
3. Copie a chave e o segredo (o segredo só aparece uma vez) para os secrets `DAILYMOTION_API_KEY` e
   `DAILYMOTION_API_SECRET`.
4. Se a chave tiver mais de um canal, crie a variável `DAILYMOTION_PROFILE_ID` com o canal certo; sem ela
   o worker usa o primeiro.

### Facebook (vídeo na Página e Reels dos cortes)

1. Em <https://developers.facebook.com/apps> crie um app do tipo **Business** e copie o **ID do app** para
   o secret `FACEBOOK_APP_ID`.
2. No **Graph API Explorer**, escolha o app, peça as permissões `pages_show_list`, `pages_read_engagement`,
   `pages_manage_posts` e `read_insights`, e gere um token de usuário.
3. Troque por um token de longa duração (Access Token Debugger → **Extend Access Token**) e, com ele,
   chame `GET /me/accounts`: o `access_token` da sua Página não expira. Salve no secret
   `FACEBOOK_PAGE_TOKEN` e o `id` da Página no secret `FACEBOOK_PAGE_ID`.
4. Opcional: `FACEBOOK_USER_TOKEN` com o token de usuário de longa duração, usado só se o Facebook recusar
   o token da Página para abrir o upload.

Os cortes prontos ganham o botão **Publicar Reel** na página de cortes. O Facebook aceita Reels de 3 a
90 segundos e no máximo 30 publicações pela API a cada 24 horas.

## Cortes: baixar e postar no TikTok, Reels e Kwai

Cada corte pronto abre com o vídeo, a chave **Editado** (1080×1920, o formato que TikTok, Reels, Kwai e Shorts pedem) ou
**Original** (o trecho horizontal do vídeo, até 1080p, sem recorte nem legenda) e os botões **Baixar**, **Texto do post**
(título do corte e link do vídeo completo) e **Publicar Reel**. No topo de cada
vídeo, **Baixar os N editados** e **Baixar os N originais** baixam todos de uma vez (o navegador pode pedir permissão para vários
downloads). A postagem automática no TikTok e no Kwai fica para depois: o TikTok só libera posts públicos
pela API depois de aprovar o app, e o Kwai não tem API aberta.

Quando o corte foi gerado em mais de um formato, a chave mostra um botão por tamanho (**Editado 9:16**, **Editado 4:5**…)
e **Baixar os N editados** baixa todos os arquivos. **Publicar Reel** só aparece quando há o 9:16.

O original é gerado junto com o editado em todo corte aprovado. Nos cortes prontos antes disso aparece **Preparar original**,
que baixa só o trecho (o VOD precisa ainda estar na Twitch). No `shorts/jobs.json` ele fica em `original` (link, tamanho e resolução).

Nenhum arquivo para baixar passa de **30 MB**: quando o editado ou o original sai maior, o worker recomprime em duas passadas
até caber (`MAX_BYTES` e `fit_size` em `worker/shorts.py`). Os menores ficam como estão. Em cortes de mais de 1 minuto e meio,
o que passar do limite sai em 720p, que fica mais limpo que 1080p nesse tamanho. Os cortes prontos antes do limite são
diminuídos sozinhos na execução seguinte.

## Imagem para stories

A página **Stories** (`docs/stories.html`) monta a arte "Estamos ao vivo" ou "Novo vídeo no canal" do modelo `shorts.psd`, direto no navegador
(não usa o Actions nem o token, a não ser para listar os vídeos da fila):

- **Vídeo:** toque na capa de um dos últimos vídeos do canal ou da fila (ou cole um link do YouTube); a thumb vem na maior
  resolução que existir. Também dá para **Enviar imagem** (útil para VODs da Twitch). Zoom e arrastar na prévia ajustam o enquadramento.
- **Ícone do hexágono:** entra sozinho pelo jogo do título (`GAME_ICONS`, em `docs/stories.js`). Dá para trocar por um dos 5
  que estavam no PSD ou **Enviar ícone**.
- **Link:** entra sozinho o link curto do vídeo (`youtu.be/…`). O que você digitar no modelo "ao vivo" fica salvo no navegador.
- **Tamanho:** Stories 9:16 (1080×1920, a moldura ocupa a tela toda: o fundo liso acima do rodapé é esticado) ou o original 2:3 (1024×1536).
- **Baixar PNG** (ou **Compartilhar**, no celular). `stories.html?url=<link do YouTube>` já abre com a thumb do vídeo.

O "Estamos ao vivo" e a moldura são fixos: vêm da camada `Estamos ao vivo gaming overlay` do PSD, exportada em
`docs/stories/modelo.webp` com os buracos transparentes. A versão "Novo vídeo no canal" (`modelo-novo.webp`) troca só o título,
reconstruído de uma captura em metade da resolução, então o título fica um pouco menos nítido que o resto. As posições da thumb (levemente girada) e do ícone são as do PSD.

## Thumbs em chinês

A página **Thumbs 中文** (`docs/thumbs.html`, aberta pelo link **Outras opções de tradução** da aba Thumb da revisão) troca o texto de uma thumb por chinês
simplificado e mantém todo o resto da imagem (pessoas, logos, nicks, fundo, efeitos e enquadramento).

1. Cole o link do vídeo (ou escolha um da fila), ou envie/cole a imagem da thumb, e clique em **Traduzir**.
   Em **Opções** dá para dizer qual texto traduzir, dar uma preferência de tradução ("mais engraçado"),
   escolher o editor da imagem e a fonte.
2. O workflow **Thumbs em chinês** (`.github/workflows/thumbs.yml`, `worker/thumb_translate.py`) faz três etapas:
   - **Tradução (Claude):** acha os textos da thumb, deixa nomes, logos e marcas como estão, interpreta a frase
     e a intenção (surpresa, humor, provocação…) e escolhe uma tradução natural para o público chinês, linha por
     linha, mantendo a linha de maior destaque como a maior. Se não der para saber qual texto traduzir, a página
     pergunta antes de mexer na imagem.
   - **Edição da imagem:** com o secret `GEMINI_API_KEY`, o Google Gemini troca o texto e reconstrói o fundo; o
     resultado é colado só na área do texto, então o resto fica idêntico à original. Sem a chave (ou se a versão
     do Gemini não passar na conferência), o editor próprio acha as linhas com OCR, apaga o texto e escreve o
     chinês com letra branca, contorno preto grosso, sombra e a mesma inclinação. Em fundos complicados o
     apagado do editor próprio pode ficar visível.
   - **Conferência (Claude):** lê a imagem final e confere se os caracteres estão certos, inteiros, sem sobra do
     texto antigo e com o resto preservado.
3. A página mostra a tradução escolhida, o pinyin, o significado de cada parte, a interpretação, por que funciona
   na Bilibili e outras opções. **Gerar com esta** refaz a imagem com outra opção (sem traduzir de novo) e
   **Usar outro texto em chinês** aceita o seu próprio texto. **Baixar PNG** baixa a imagem: 1920×1080 quando a
   thumb é 16:9; em outras proporções, o tamanho original sem cortar nada.

Também dá para traduzir direto na tela **Revisar e subir para a Bilibili**: na aba **Thumb**, marque
**Traduzida para chinês (中文)** e clique em **Traduzir para chinês**. Usa a imagem enviada em "Enviar outra
imagem", se houver, senão a original do YouTube. Quando fica pronta, a prévia mostra a thumb em chinês e ela vira
a capa do envio ao salvar ou aprovar. **Outras opções de tradução** abre a página Thumbs 中文 com as alternativas.

Configuração (Settings → Secrets and variables → Actions):
- `ANTHROPIC_API_KEY` (obrigatório): crie em <https://platform.claude.com/settings/keys>. Usa o Claude Opus 5.5
  (mude com a variável `CLAUDE_MODEL`). Cada thumb custa alguns centavos de dólar.
- `GEMINI_API_KEY` (opcional, recomendado): crie em <https://aistudio.google.com/apikey> (precisa de faturamento
  ativo; o modelo de imagem não tem cota grátis). Usa o `gemini-3-pro-image` (cerca de US$ 0,13 por imagem);
  mude com a variável `GEMINI_IMAGE_MODEL` (ex.: `gemini-nano-banana-3`, mais barato).

As imagens enviadas ficam em `thumbs/in/` e as prontas em `thumbs/out/` (públicas se o repositório for público).

## Título e descrição em chinês

A Bilibili não traduz o título para o público chinês. A tradução automática dela (títulos, descrições, comentários
e danmaku) aparece só para quem usa o app ou o site em **inglês** ou **chinês tradicional**; quem usa em chinês
simplificado (o padrão na China) vê o título exatamente como foi enviado. Por isso vale publicar em chinês.

Na tela **Revisar e subir para a Bilibili**, aba **Texto**, o quadro **Título e descrição em chinês** pede ao Claude 3 títulos
(recomendado, mais chamativo e mais informativo, com o nome do jogo entre 【】 como 【War3】), uma descrição curta e
tags no jeito que o público chinês busca, cada um com a tradução de volta para o português. Nada muda até você clicar
em **Usar este título**, **Usar esta descrição**, **Adicionar às tags** ou **Usar tudo**; **Voltar ao original**
desfaz. Em **Opções** dá para dar uma preferência ("citar que o jogador é brasileiro").

**Sem chave da API (modo manual, sem custo extra):** clique em **Copiar pedido**, cole no app do Claude que você já usa,
copie a resposta inteira e cole no campo da tela; **Ler resposta** mostra as mesmas opções para usar. O mesmo vale para a
thumb: na aba **Thumb**, marque **Traduzida para chinês (中文)**, abra a thumb e salve a imagem, clique em **Copiar
pedido**, anexe a imagem no app do Claude junto com o pedido e cole a resposta de volta. **Montar a thumb em chinês**
manda a resposta para o workflow **Thumbs em chinês**, que monta a imagem com o editor próprio (sem chave nenhuma) em 1 a
3 minutos. Sem a chave da Anthropic a conferência final pelo Claude e o Gemini ficam de fora.

Com a chave, o botão automático fica em **Opções**: o pedido vai para `textos/jobs.json` e o workflow **Títulos em chinês** (`.github/workflows/textos-zh.yml`,
`worker/text_zh.py`) responde em cerca de 1 minuto. Usa o mesmo secret `ANTHROPIC_API_KEY` das Thumbs em chinês
(e a variável `CLAUDE_MODEL`). Custa menos de 1 centavo de dólar por pedido.

## Ideias para as redes

A aba **Ideias** (`docs/ideias.html`) é um mural de postagens de outros perfis que você guarda como referência,
e um botão que transforma cada uma em ideias parecidas para os seus jogos de RTS.

1. Cole o link de um post (TikTok, Reels, Shorts, YouTube, X, Reddit ou qualquer site) e clique em **Guardar**.
   Dá para marcar o jogo (os mesmos perfis de tags do site), o que chamou atenção (gancho, formato, edição, thumb,
   texto, tema), uma nota e um print. Colar uma imagem com Ctrl+V também anexa o print.
   `ideias.html?url=<link>` já abre com o link preenchido.
2. O workflow **Ideias para as redes** (`.github/workflows/ideias.yml`, `worker/ideias.py`) busca a imagem, o
   texto, o perfil e os números do post, sem login: YouTube por oEmbed (e views, curtidas e comentários com
   `YOUTUBE_API_KEY`), TikTok e X por oEmbed público, Reddit pelo `.json` do post, e as tags `og:` da página nos
   outros sites. Instagram e Facebook costumam esconder o post de quem não está logado: a Vitrine tenta o oEmbed
   da Meta com `FACEBOOK_PAGE_TOKEN` (só funciona se o app tiver o recurso "oEmbed Read") e, se não der, o cartão
   pede um print.
3. **Fazer a minha versão** (ou "Já fazer a minha versão ao guardar", marcado por padrão): o Claude olha a
   imagem e o texto do post, explica por que ele prende, resume a estrutura e devolve 4 ideias para o jogo
   escolhido (ou misturando os jogos), cada uma com gancho, formato, de onde tirar o material (usa os títulos
   dos seus vídeos e lives recentes de `data/youtube.json`), roteiro em passos e legenda pronta com **Copiar**.
   **Gerar mais 4** pede ideias novas sem repetir as anteriores; as versões antigas ficam guardadas no cartão.

Precisa do secret `ANTHROPIC_API_KEY` (o mesmo das Thumbs em chinês). Leva de 1 a 2 minutos. O mural fica em
`ideias/referencias.json`; as imagens dos posts em `ideias/img/` e os prints em `ideias/in/`.

## Números

A página **Números** (`docs/stats.html`) abre em **Meu canal**: tudo que saiu no YouTube (vídeos, lives e Shorts), sem
depender da fila.

- **Seu canal no YouTube:** views ganhas desde ontem e em 7 dias, e o vídeo, a live e o Short típicos (a mediana dos
  últimos 30 de cada tipo com pelo menos 3 dias no ar).
- **Últimos envios:** por ordem de chegada, dos que mais crescem ou dos mais vistos, com filtro por tipo.
- **Antigos que voltaram a crescer:** vídeos com mais de 30 dias que ganharam ao menos 40 views na semana e 2,5 vezes o
  ritmo de antes. Com os avisos no celular ligados, os novos da lista chegam como aviso.
- **Quem puxa views:** jogadores, torneios, raças do Warcraft 3 e formatos de título, tirados dos títulos e comparados pela
  mediana de views (`worker/titulos.py`). Grupos com menos de 5 vídeos ficam no fim, mais claros.

Quem coleta é `worker/canal.py`, no workflow **Estatísticas**: lê as três abas do canal (~1 minuto) e grava `canal.json` (o
site) e `historico.json` (um ponto por vídeo quando o número muda, 70 dias) na branch `canal`, sempre em um commit só. Sem
`YOUTUBE_API_KEY` o YouTube arredonda as views a partir de mil nos vídeos que não estão entre os 15 mais novos de cada tipo;
com ela, todas vêm exatas (~170 unidades por dia, de 10.000 grátis), e os antigos que voltam a crescer aparecem mais cedo.

**Bilibili** e **Todas** mostram os vídeos enviados pela fila: a tabela vem no alto, dos mais vistos para os menos
vistos, com cada um comparado à média do canal ("4,6 vezes a média"; vídeo com menos de 3 dias fica fora da conta).
Tocar num vídeo mostra todos os números e os botões **Fazer story**, **Procurar
cortes** e **Copiar link**. Os Reels dos cortes aparecem numa lista à parte, em **Todas**.

O workflow **Estatísticas** (`.github/workflows/estatisticas.yml`) coleta os números todo dia às 06:17
(horário de Brasília) e grava em `stats/stats.json`; o botão **Atualizar números** roda na hora.

No computador, clique no título de uma coluna para ordenar e em **Baixar planilha** para um CSV que abre no Excel (respeita a busca e a ordem da tela).

**Ganhando views agora (1 h / 12 h / 24 h):** abaixo da tabela, um ranking dos vídeos que mais ganharam views
no YouTube e na Bilibili no período escolhido. Vem do workflow **Views de hora em hora**
(`.github/workflows/views-hora.yml` + `worker/stats_hourly.py`), que coleta só as views uma vez por hora e grava
`hourly.json` na branch `views-hora` (um único commit sem histórico, guarda as últimas ~50 h). Como o cron do
GitHub neste repositório atrasa horas, cada execução fica acordada ~5 h coletando de hora em hora e depois
dispara a próxima; o cron a cada 3 h só religa a corrente se ela parar. Custo: 1 unidade da cota da YouTube
Data API por coleta (de 10.000 por dia) e minutos grátis do Actions (repositório público). Os números de
12 h e 24 h só ficam completos depois de 12 h e 24 h de coleta; até lá a página avisa e mostra o período real.
Sem configuração extra ele usa o yt-dlp para o YouTube e o login da Bilibili que já existe. Se a Bilibili
não devolveu o BV no envio, a coleta procura pelo título e grava o BV na fila. Opcional: o secret
`YOUTUBE_API_KEY` (YouTube Data API v3, cota grátis) deixa a parte do YouTube mais rápida e estável.

**Dados da Bilibili (Creator Center):** com o mesmo login, a coleta lê o painel de criador da Bilibili e mostra
de onde vêm as views (busca, vídeos relacionados, recomendação da página inicial, seu perfil, feed de seguidores),
em que aparelho assistem e, por vídeo, quanto do vídeo as pessoas assistem em média, a taxa de quem vai até o fim,
quantos saem nos primeiros 3 segundos (comparado com vídeos parecidos) e quantas views vêm de seguidores. A
Bilibili só dá a origem das views para o canal todo (não por vídeo) e não dá a curva de retenção pela API, então
o painel mostra esses números no lugar. São rotas não oficiais do painel: se a Bilibili mudar, essa parte some
e o resto continua.

## Plano B: rodar no seu computador (runner self-hosted)

Se o YouTube bloquear o GitHub, dá para manter tudo igual (site, fila, botões) e só fazer o processamento
rodar numa máquina sua, com a sua internet:

1. **Settings → Actions → Runners → New self-hosted runner** e siga as instruções (Linux, macOS ou
   Windows com WSL são os mais simples).
2. Na máquina, instale **Python 3.12**, **ffmpeg** e **Deno** (<https://deno.com>).
3. **Settings → Secrets and variables → Actions → Variables → New variable:** `RUNNER_LABEL` = `self-hosted`.

Pronto: o mesmo workflow passa a rodar no seu computador (ele precisa estar ligado). Para voltar ao
GitHub, apague a variável.

**Envio interrompido:** no runner self-hosted, o vídeo baixado do YouTube fica guardado em
`<tool cache do runner>/vitrine-videos` (ou na pasta da variável `VIDEO_CACHE_DIR`) até o envio dar certo.
Se o envio para a Bilibili falhar ou a máquina desligar no meio, a próxima tentativa reaproveita o arquivo
(ou continua o download de onde parou) em vez de baixar tudo de novo; o cartão da fila avisa quanto ficou
guardado. Arquivos de envios abandonados saem depois de 7 dias. O envio para a Bilibili em si recomeça do
zero (o biliup 1.2.9 não continua um envio pela metade). No runner do GitHub a máquina é apagada a cada
execução, então não há o que reaproveitar.

> **Atenção:** em repositório **público** o GitHub recomenda não usar runner self-hosted, porque um pull
> request de outra pessoa poderia rodar código na sua máquina. Se for usar o plano B, deixe o repositório
> privado ou, em **Settings → Actions → General**, exija aprovação para workflows de forks.

## Limites a saber

- **Disco do runner do GitHub:** ~14 GB livres por padrão; o workflow apaga ferramentas que não usa e
  sobram dezenas de GB. Vídeos muito longos em 4K podem passar disso.
- **Tempo:** cada execução pode durar até 6 h. O worker para de pegar vídeos novos depois de 5 h e o
  resto fica para a próxima execução.
- **Formato:** o vídeo é baixado no melhor formato disponível e juntado em `.mkv` (a Bilibili aceita e
  recodifica). Nada é recomprimido.
- **Thumb:** convertida para JPG; se passar de 2 MB é recomprimida.
- **Limites da Bilibili:** título até 80 caracteres, descrição até 2000, até 12 tags (cada uma até 20).
  O site já corta nesses limites.
- **biliup 1.2.9:** é a última versão com instalação rápida (as mais novas precisam compilar Rust). Se um
  dia o envio parar de funcionar, atualizar o biliup em `worker/requirements.txt` é o primeiro passo.

## Velocidade do site e dos envios

- **Cliques valem na hora.** Pôr na espera, aprovar, tirar e excluir mudam a tela no clique; a gravação vai por trás e
  vários cliques seguidos viram um commit só. Se a gravação falhar, a tela volta como estava e aparece "Tentar de novo".
- **Lista de espera, exclusões e avisos dispensados não ligam o servidor:** o commit leva `[skip ci]`.
- **Dados:** `ghFetch` (`docs/ui.js`) guarda cada arquivo do repositório e só baixa de novo o que mudou (ETag). As
  análises de títulos e thumbs das sugestões ficam em `data/suggestions-analysis.json`, que o site não precisa baixar.
- **Páginas:** `docs/sw.js` abre tudo da cópia guardada e depois confere se há arquivo novo. Quando há, troca todos
  juntos em silêncio, e a versão nova entra na próxima vez que você abrir uma página. Arquivo novo em `docs/` precisa entrar na lista `SHELL`.
- **Envios:** enquanto um vídeo sobe, o próximo já é baixado (`Prefetch`, em `worker/run.py`). O tempo de cada etapa
  fica em `took` na fila e alimenta a hora prevista mostrada no site. O ffmpeg fica no cache do Actions.
- **Barra do envio:** `docs/envio.js` mostra o que está subindo em todas as páginas fora da Fila.

## No celular

Até 760px de largura o site muda de cara (no computador continua igual):

- **Menu embaixo** com Fila, Cortes, Criar, Números e Mais. O ponto no topo mostra a situação; tocar nele abre as
  conexões, a próxima execução e o Processar agora.
- **Voltar do Android** fecha a janela aberta e mantém a lista onde estava. Mudanças não salvas na revisão ficam
  guardadas no aparelho e voltam ao reabrir o vídeo.
- **Segurar o dedo** num vídeo seleciona vários; o ⋯ de cada um tem todas as opções.
- **Compartilhar:** com o site instalado como aplicativo, use Compartilhar > Vitrine no app do YouTube e a revisão do
  vídeo abre na hora. Se o aplicativo já estava instalado, o Android pode levar um tempo para mostrar a opção;
  reinstalar resolve na hora.
- **Sem internet** o site abre com os últimos dados. O que você mudar na fila e nos cortes é enviado quando a conexão volta.

### Avisos no celular

O celular avisa quando um vídeo antigo do canal volta a crescer, quando um vídeo é enviado, quando o envio falha ou quando a
Bilibili recusa na análise.

1. No celular, abra **Mais → Avisos no celular → Ativar neste aparelho** e toque em **Copiar código**.
2. Toque em **Abrir os secrets** e crie o secret `PUSH_DEVICE` com o código. Para mais de um aparelho, um código por linha.
3. Volte e toque em **Mandar um teste**.

O código tem o endereço do aparelho e a chave que assina os avisos, por isso só pode ficar no secret. A opção
"só quando der erro" fica em `data/avisos.json`.

## Secrets e variáveis

| Nome | Tipo | Obrigatório | Para quê |
|---|---|---|---|
| `BILIBILI_COOKIES_JSON` | secret | sim (ou os dois abaixo) | Login da Bilibili (`cookies.json` do biliup) |
| `BILIBILI_SESSDATA` / `BILIBILI_BILI_JCT` | secret | alternativa | Login pelos cookies do navegador |
| `YOUTUBE_COOKIES` | secret | recomendado | cookies.txt do YouTube contra bloqueio de bot |
| `YTDLP_PROXY` | secret | não | Proxy para o yt-dlp (ex.: `socks5://usuario:senha@host:porta`) |
| `BILIBILI_DEFAULT_TAG` | variável | não | Tag usada quando o vídeo não tem nenhuma (padrão `YouTube`; a Bilibili exige ao menos uma) |
| `RUNNER_LABEL` | variável | não | `self-hosted` para rodar no seu computador |
| `DAILYMOTION_API_KEY` / `DAILYMOTION_API_SECRET` | secret | para o Dailymotion | Chave privada da API do Dailymotion |
| `DAILYMOTION_PROFILE_ID` | variável | não | Canal do Dailymotion, se a chave tiver mais de um |
| `FACEBOOK_APP_ID` / `FACEBOOK_PAGE_ID` / `FACEBOOK_PAGE_TOKEN` | secret | para o Facebook | App da Meta, Página e token da Página |
| `FACEBOOK_USER_TOKEN` | secret | não | Token de usuário de longa duração, reserva para abrir o upload |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | secret | não | Clipes do público como sinal extra nos cortes de VODs da Twitch e VODs novos analisados sozinhos |
| `PUSH_DEVICE` | secret | não | Aparelhos que recebem os avisos (código gerado em Mais → Avisos no celular) |
| `VIDEO_CACHE_DIR` | variável | não | Pasta onde o runner self-hosted guarda o vídeo baixado até o envio dar certo |
| `YOUTUBE_API_KEY` | secret | não | Números do YouTube pela Data API na página Números (views exatas do canal inteiro) |
| `ANTHROPIC_API_KEY` | secret | para Thumbs em chinês, Títulos em chinês, Ideias e Títulos dos cortes | Claude: escolhe a tradução, explica e confere a imagem; sugere título, descrição e tags em chinês; gera as ideias da aba Ideias |
| `GEMINI_API_KEY` | secret | não (recomendado) | Google Gemini: troca o texto da thumb reconstruindo o fundo |
| `CLAUDE_MODEL` / `GEMINI_IMAGE_MODEL` | variável | não | Trocar os modelos usados em Thumbs em chinês (o `CLAUDE_MODEL` vale também para Ideias) |

## Estrutura

```
docs/                     site (GitHub Pages)
queue/queue.json          fila (o que ainda está em andamento)
queue/sent.json           enviados já resolvidos (criado pelo workflow)
worker/queue_store.py     separa os enviados da fila
queue/catalog.json        playlists/canais do "Catálogo antigo" esperando você escolher os vídeos
queue/covers/             thumbs enviadas pelo site
worker/run.py             download + upload, catálogo antigo e análise da Bilibili
worker/notify.py          avisos no celular (Web Push)
worker/due.py             decide se a execução de hora em hora tem algo a fazer
worker/shorts.py          análise e geração dos cortes para Shorts (e Reels no Facebook)
worker/shortspick.py      escolha dos trechos: reações, tamanho do corte e nota que aprende
worker/shortstext.py      nomes, correções da legenda e títulos dos cortes
worker/platforms.py       envio para Dailymotion e Facebook, e leitura dos números
worker/canal.py           o canal inteiro do YouTube, todo dia (Números > Meu canal)
worker/yt_tabs.py         abas e feeds públicos do canal, sem chave de API
worker/titulos.py         jogadores, torneios, raças e formato tirados dos títulos
worker/acervo.py          põe um vídeo antigo por dia na análise dos cortes
worker/stats.py           coleta diária para a página Números
worker/stats_hourly.py    coleta de hora em hora (ranking "Ganhando views agora")
stats/stats.json          números de cada vídeo por plataforma (criado pelo workflow)
shorts/jobs.json          vídeos analisados e cortes sugeridos
worker/thumb_translate.py tradução das thumbs para chinês (Claude + Gemini ou editor próprio)
thumbs/jobs.json          pedidos de tradução de thumbs; imagens em thumbs/in e thumbs/out
worker/text_zh.py         sugestão de título, descrição e tags em chinês (Claude)
textos/jobs.json          pedidos de sugestão de título em chinês
worker/ideias.py          aba Ideias: dados dos posts de referência e ideias geradas pelo Claude
ideias/referencias.json   mural de referências; imagens em ideias/img e prints em ideias/in
.github/workflows/        GitHub Actions
```

Para rodar o worker localmente sem gravar no git: `NO_PUSH=1 python worker/run.py`.
