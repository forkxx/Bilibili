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

## Como funciona a fila

| Status | O que significa |
|---|---|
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

Marcando **"Enviar automaticamente com os dados do YouTube"** ao adicionar, o vídeo pula a revisão.

**Agendamento:** a Bilibili aceita publicação agendada de 2 horas a 15 dias depois do envio.
- Entre 2h e 15 dias: o vídeo é enviado na hora e fica agendado na própria Bilibili.
- Mais de 15 dias: o workflow (que roda de hora em hora) espera e envia quando faltar menos de 15 dias.
- Menos de 2h: espera chegar o horário e publica direto (pode atrasar até ~1h por causa do intervalo do cron).

## Configuração (uma vez só)

### 1. Ativar o site

1. No repositório: **Settings → Pages → Build and deployment → Source: Deploy from a branch**.
2. Branch `main`, pasta **`/docs`** → Save.
3. Em alguns minutos o site fica em `https://forkxx.github.io/bilibili/`.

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

Mesmo com cookies o YouTube pode continuar bloqueando de vez em quando. Se isso virar rotina, use o
plano B abaixo.

### 5. Testar

Adicione um link no site. Em ~1 minuto o status muda para **Rascunho** (acompanhe em **Execuções**).
Revise, aprove e aguarde o envio.

## Cortes para Shorts

A página **Cortes p/ Shorts** (`docs/shorts.html`, link no topo do site) sugere trechos dos vídeos longos
para virar Shorts e gera o vídeo vertical 9:16 pronto para postar.

1. Cole o link do vídeo (ou escolha um da fila) e clique em **Analisar**.
2. O workflow **Cortes para Shorts** (`.github/workflows/shorts.yml`) baixa só o áudio e pontua cada segundo
   do vídeo com três sinais:
   - **Mais assistidos:** o gráfico de "momentos mais revistos" do YouTube (só existe em vídeos com views
     suficientes; sem ele, os outros sinais ganham mais peso);
   - **Áudio:** volume alto e subidas bruscas (batalhas, gritos, narração empolgada);
   - **Transcrição:** feita com o Whisper (`faster-whisper`) na própria CPU do runner, sem chave de API.
     Conta ritmo da fala, exclamações e expressões como "nossa", "olha isso", "não acredito".
3. O site mostra os melhores trechos com nota, motivos, a fala transcrita e um gráfico do vídeo inteiro.
   A prévia toca o trecho do YouTube já no enquadramento vertical escolhido.
4. Ajuste início/fim, formato (**vídeo inteiro com fundo desfocado**, bom para RTS, ou **tela cheia**
   cortando as laterais), posição, zoom e legenda, e clique em **Aprovar e gerar**.
5. Em poucos minutos o MP4 (1080×1920, legenda queimada opcional) aparece com o botão **Baixar MP4**.
   Os arquivos ficam na release `shorts` do repositório (Releases), que pode ser limpa quando quiser.

Um vídeo de 1 hora leva uns 15 a 25 minutos para analisar. Usa o mesmo secret `YOUTUBE_COOKIES`.
Variáveis opcionais: `WHISPER_MODEL` (`small` por padrão; `base` é mais rápido, `medium` mais preciso)
e `WHISPER_LANGUAGE` (`pt` por padrão). A transcrição fica salva em `shorts/transcripts/` e, como a fila,
é pública se o repositório for público.

## Plano B: rodar no seu computador (runner self-hosted)

Se o YouTube bloquear o GitHub, dá para manter tudo igual (site, fila, botões) e só fazer o processamento
rodar numa máquina sua, com a sua internet:

1. **Settings → Actions → Runners → New self-hosted runner** e siga as instruções (Linux, macOS ou
   Windows com WSL são os mais simples).
2. Na máquina, instale **Python 3.12**, **ffmpeg** e **Deno** (<https://deno.com>).
3. **Settings → Secrets and variables → Actions → Variables → New variable:** `RUNNER_LABEL` = `self-hosted`.

Pronto: o mesmo workflow passa a rodar no seu computador (ele precisa estar ligado). Para voltar ao
GitHub, apague a variável.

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

## Secrets e variáveis

| Nome | Tipo | Obrigatório | Para quê |
|---|---|---|---|
| `BILIBILI_COOKIES_JSON` | secret | sim (ou os dois abaixo) | Login da Bilibili (`cookies.json` do biliup) |
| `BILIBILI_SESSDATA` / `BILIBILI_BILI_JCT` | secret | alternativa | Login pelos cookies do navegador |
| `YOUTUBE_COOKIES` | secret | recomendado | cookies.txt do YouTube contra bloqueio de bot |
| `YTDLP_PROXY` | secret | não | Proxy para o yt-dlp (ex.: `socks5://usuario:senha@host:porta`) |
| `BILIBILI_DEFAULT_TAG` | variável | não | Tag usada quando o vídeo não tem nenhuma (padrão `YouTube`; a Bilibili exige ao menos uma) |
| `RUNNER_LABEL` | variável | não | `self-hosted` para rodar no seu computador |

## Estrutura

```
docs/                     site (GitHub Pages)
queue/queue.json          fila
queue/covers/             thumbs enviadas pelo site
worker/run.py             download + upload
worker/shorts.py          análise e geração dos cortes para Shorts
shorts/jobs.json          vídeos analisados e cortes sugeridos
.github/workflows/        GitHub Actions
```

Para rodar o worker localmente sem gravar no git: `NO_PUSH=1 python worker/run.py`.
