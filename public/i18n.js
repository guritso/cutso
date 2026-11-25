/* Cutso — idioma da interface (Português / English).
 *
 * O português é o idioma-fonte: o app.js continua escrevendo em português e este módulo
 * traduz o DOM para inglês quando o usuário escolhe EN. Em PT nada é alterado.
 *  - Textos e atributos (placeholder, title, aria-label) são traduzidos por dicionário exato
 *    ou por padrões com números/datas.
 *  - Texto do usuário (títulos, transcrição, nomes) nunca é traduzido: elementos com
 *    [data-no-i18n], .project-title, textarea, code e pre são ignorados.
 *  - O idioma fica salvo em localStorage ("cutso_lang"); sem escolha, segue o idioma do navegador.
 * Arquivo gerado a partir do dicionário; para adicionar um texto novo, inclua-o em EN abaixo.
 */
(function () {
  "use strict";

  var KEY = "cutso_lang";
  var SUPPORTED = ["pt", "en"];

  function detect() {
    try {
      var saved = localStorage.getItem(KEY);
      if (SUPPORTED.indexOf(saved) >= 0) return saved;
    } catch (e) { /* storage indisponível */ }
    var nav = String(navigator.language || "pt").toLowerCase();
    return nav.indexOf("en") === 0 ? "en" : "pt";
  }

  var lang = detect();

  var EN = {
  "Cortes": "Clips",
  "Cortar vídeo": "Cut video",
  "Editor": "Editor",
  "Exportados": "Exports",
  "Publicar": "Publish",
  "Agenda": "Schedule",
  "Contas": "Accounts",
  "Sistema": "System",
  "Configurações": "Settings",
  "Sair": "Sign out",
  "← Voltar": "← Back",
  "MCP & Cookies": "MCP & Cookies",
  "Entrar": "Sign in",
  "Gerar clipes": "Generate clips",
  "Vídeo": "Video",
  "Contas conectadas": "Connected accounts",
  "Agenda de publicações": "Publishing schedule",
  "Configurações (MCP & Cookies)": "Settings (MCP & Cookies)",
  "Autorizar conexão MCP": "Authorize MCP connection",
  "Conexão MCP (OAuth):": "MCP connection (OAuth):",
  "entre no Cutso para autorizar": "sign in to Cutso to authorize",
  "Cliente MCP": "MCP client",
  "Criar conta ou entrar": "Create account or sign in",
  "Entrar no workspace": "Sign in to your workspace",
  "Entre com seu e-mail e senha ou crie uma nova conta para acessar o studio.": "Sign in with your email and password, or create a new account to access the studio.",
  "Entre com seu e-mail e senha cadastrados.": "Sign in with your registered email and password.",
  "E-mail": "Email",
  "Senha": "Password",
  "voce@exemplo.com": "you@example.com",
  "mínimo 8 caracteres": "minimum 8 characters",
  "Criar conta": "Create account",
  "Informe um e-mail válido.": "Enter a valid email address.",
  "A senha precisa ter pelo menos 8 caracteres.": "The password must have at least 8 characters.",
  "Entrando...": "Signing in...",
  "Criando conta...": "Creating account...",
  "Conta criada com sucesso": "Account created successfully",
  "Login realizado": "Signed in",
  "Não foi possível autenticar.": "Could not sign in.",
  "Erro na autenticação": "Authentication error",
  "Cole o link do YouTube ou vídeo MP4 aqui...": "Paste a YouTube link or MP4 video here...",
  "Enviar arquivo": "Upload file",
  "Gerar cortes agora ›": "Generate clips now ›",
  "Clipe apenas conteúdo seu ou autorizado · Gere na web ou salve como rascunho para sua IA via MCP": "Clip only your own or authorized content · Generate on the web or save as a draft for your AI via MCP",
  "Seus clipes": "Your clips",
  "Todos": "All",
  "Prontos": "Ready",
  "Rascunhos MCP": "MCP drafts",
  "Erros": "Errors",
  "Buscar vídeos...": "Search videos...",
  "Mais recente": "Most recent",
  "Mais cortes": "Most clips",
  "Maior duração": "Longest",
  "↻ Atualizar": "↻ Refresh",
  "Cole um link ou envie um arquivo de vídeo": "Paste a link or upload a video file",
  "Informe um link http(s) válido": "Enter a valid http(s) link",
  "Carregando informações do vídeo...": "Loading video information...",
  "Arquivo local": "Local file",
  "Link externo": "External link",
  "Nenhum vídeo encontrado neste filtro.": "No videos found for this filter.",
  "Nenhum vídeo analisado ainda.": "No videos analyzed yet.",
  "Cole um link acima ou envie um arquivo MP4/MOV para gerar cortes 9:16.": "Paste a link above or upload an MP4/MOV file to generate 9:16 clips.",
  "Rascunho MCP": "MCP draft",
  "Falhou": "Failed",
  "Sem título": "Untitled",
  "Na fila": "Queued",
  "Baixando": "Downloading",
  "Transcrevendo": "Transcribing",
  "Selecionando cortes": "Selecting clips",
  "Processando": "Processing",
  "Pronto": "Ready",
  "Concluído": "Completed",
  "Agendado": "Scheduled",
  "Publicando": "Publishing",
  "Publicado": "Published",
  "preparando o download": "preparing download",
  "baixando o vídeo": "downloading the video",
  "extraindo o áudio": "extracting audio",
  "transcrevendo o áudio (Whisper)": "transcribing audio (Whisper)",
  "buscando legendas do YouTube": "fetching YouTube captions",
  "rascunho salvo para MCP": "draft saved for MCP",
  "escolhendo cortes com Gemini AI": "choosing clips with Gemini AI",
  "selecionando melhores trechos": "selecting the best moments",
  "pronto": "ready",
  "preparando a transcrição": "preparing transcription",
  "renderizando": "rendering",
  "✂ Trecho do vídeo": "✂ Video range",
  "◎ O que procurar no vídeo?": "◎ What to look for in the video?",
  "◷ Duração de cada clipe": "◷ Length of each clip",
  "▣ Estilo da legenda e visual": "▣ Caption style and look",
  "Duração automática indisponível sem cookies neste link; ajuste a duração total (s) ou": "Automatic duration is unavailable without cookies for this link; adjust the total duration (s) or",
  "configure cookies.txt": "set up cookies.txt",
  "Duração real detectada:": "Actual duration detected:",
  "⚡ Viral": "⚡ Viral",
  "☺ Humor": "☺ Humor",
  "🎙 Podcast": "🎙 Podcast",
  "💡 Dicas": "💡 Tips",
  "🔥 Polêmicas": "🔥 Controversial",
  "✎ Escrever": "✎ Write your own",
  "Ganchos curtos, perguntas e frases de impacto.": "Short hooks, questions and punchy lines.",
  "Momentos descontraídos, reações e histórias leves.": "Relaxed moments, reactions and light stories.",
  "Blocos narrativos completos de pergunta e resposta.": "Complete question-and-answer story blocks.",
  "Explicações práticas, passos e aprendizados.": "Practical explanations, steps and lessons.",
  "Opiniões fortes, contrastes e debates.": "Strong opinions, contrasts and debates.",
  "Prioriza trechos com o tema ou instruções que você escrever.": "Prioritizes moments matching the topic or instructions you write.",
  "Ex.: momentos falando sobre vendas, IA ou bastidores...": "E.g.: moments about sales, AI or behind the scenes...",
  "15 a 30 s": "15 to 30 s",
  "30 a 90 s": "30 to 90 s",
  "1 a 2 min": "1 to 2 min",
  "2 a 5 min": "2 to 5 min",
  "Personalizar": "Custom",
  "Mínimo (s)": "Minimum (s)",
  "Máximo (s)": "Maximum (s)",
  "Nota: cortes acima de 89 s excedem o limite do Instagram/Facebook Reels (use a opção de liberar limite ao renderizar).": "Note: clips longer than 89 s exceed the Instagram/Facebook Reels limit (use the option to lift the limit when rendering).",
  "Enquadramento 9:16": "9:16 framing",
  "Recortar ao centro (tela cheia)": "Crop to center (full screen)",
  "Inteiro com fundo desfocado": "Full frame with blurred background",
  "Legendas automáticas": "Automatic captions",
  "Caixa alta": "Uppercase",
  "Amarelo viral": "Viral yellow",
  "Branco limpo": "Clean white",
  "Lavanda Cutso": "Cutso lavender",
  "PALAVRA EM DESTAQUE": "HIGHLIGHTED WORD",
  "LEGENDA MINIMALISTA": "MINIMAL CAPTION",
  "ESTILO ESTÚDIO": "STUDIO STYLE",
  "Clipes estimados": "Estimated clips",
  "Trecho analisado": "Analyzed range",
  "Transcrição": "Transcription",
  "Motor na web": "Web engine",
  "Gemini AI ativo": "Gemini AI active",
  "Rascunho MCP / Heurística": "MCP draft / Heuristic",
  "Indisponível (instale faster-whisper)": "Unavailable (install faster-whisper)",
  "Salvar como rascunho (MCP)": "Save as draft (MCP)",
  "Cancelar": "Cancel",
  "Salvando rascunho...": "Saving draft...",
  "Criando rascunho...": "Creating draft...",
  "Enviando arquivo...": "Uploading file...",
  "Iniciando análise...": "Starting analysis...",
  "Gerar agora na web": "Generate now on the web",
  "Reanalisar": "Re-analyze",
  "Excluir": "Delete",
  "Rascunho pronto para sua IA via MCP": "Draft ready for your AI via MCP",
  "ID do vídeo:": "Video ID:",
  "· Foco:": "· Focus:",
  "· Duração alvo:": "· Target length:",
  "No seu cliente MCP, peça para a IA chamar": "In your MCP client, ask the AI to call",
  ", ler": ", read",
  "e enviar os cortes com": "and submit the clips with",
  "(ou usar": "(or use",
  ").": ").",
  "O arquivo de vídeo original não está disponível no servidor, então os cortes não podem ser renderizados. Importe o vídeo novamente (link ou arquivo MP4/MOV).": "The original video file is not available on the server, so clips cannot be rendered. Import the video again (link or MP4/MOV file).",
  "Analisando vídeo e preparando transcrição...": "Analyzing video and preparing transcription...",
  "Aviso:": "Warning:",
  "Este vídeo ainda não tem transcrição. Use \"Transcrever novamente (Whisper)\" ou cole uma transcrição manual abaixo (uma linha por frase, opcionalmente com": "This video has no transcript yet. Use \"Transcribe again (Whisper)\" or paste a manual transcript below (one line per sentence, optionally starting with",
  "no início) e salve.": "at the start) and save.",
  "Editar ou colar transcrição": "Edit or paste transcript",
  "[00:05] Frase inicial do vídeo...": "[00:05] Opening sentence of the video...",
  "Salvar transcrição": "Save transcript",
  "Transcrever novamente (Whisper)": "Transcribe again (Whisper)",
  "Gemini AI": "Gemini AI",
  "IA via MCP": "AI via MCP",
  "Automático": "Automatic",
  "Aguardando": "Waiting",
  "Aguardando análise concluir...": "Waiting for the analysis to finish...",
  "Aguardando geração via MCP ou clique em 'Gerar agora na web'.": "Waiting for generation via MCP, or click 'Generate now on the web'.",
  "Sem cortes encontrados para estes critérios.": "No clips found for these criteria.",
  "Abrir logs ao gerar": "Open logs when generating",
  "Logs de processamento": "Processing logs",
  "Copiar logs": "Copy logs",
  "Logs copiados": "Logs copied",
  "Sem logs ainda.": "No logs yet.",
  "Aguardando registros de execução...": "Waiting for execution logs...",
  "1. Download / Mídia": "1. Download / Media",
  "2. Transcrição": "2. Transcription",
  "3. Escolha de clipes": "3. Clip selection",
  "falha no download": "download failed",
  "sem transcrição": "no transcript",
  "aguardando": "waiting",
  "rascunho MCP": "MCP draft",
  "Gerando cortes...": "Generating clips...",
  "Cortes gerados": "Clips generated",
  "Transcrição atualizada": "Transcript updated",
  "Transcrição iniciada": "Transcription started",
  "Vídeo excluído": "Video deleted",
  "Nenhum corte dentro do limite de Reels": "No clip within the Reels limit",
  "Início (s)": "Start (s)",
  "Fim (s)": "End (s)",
  "Descrição": "Description",
  "Hashtags": "Hashtags",
  "Recortar ao centro 9:16": "Crop to center 9:16",
  "Legenda Amarela": "Yellow caption",
  "Legenda Branca": "White caption",
  "Legenda Lavanda": "Lavender caption",
  "legendas": "captions",
  "caixa alta": "uppercase",
  "Posição horizontal do recorte:": "Horizontal crop position:",
  "Salvar alterações": "Save changes",
  "Salvando...": "Saving...",
  "Salvo ✓": "Saved ✓",
  "Renderizar 9:16": "Render 9:16",
  "Baixar MP4": "Download MP4",
  "Agendar": "Schedule",
  "Corte salvo": "Clip saved",
  "Renderização iniciada": "Rendering started",
  "Corte": "Clip",
  "Nenhum vídeo exportado ainda.": "No videos exported yet.",
  "Abra um projeto em Cortar vídeo e clique em Renderizar 9:16.": "Open a project in Cut video and click Render 9:16.",
  "Ir para Cortar vídeo": "Go to Cut video",
  "Baixar": "Download",
  "Abrir": "Open",
  "Conecte uma conta primeiro": "Connect an account first",
  "Agendar publicação": "Schedule post",
  "Conta": "Account",
  "Título": "Title",
  "Legenda": "Caption",
  "Data e hora": "Date and time",
  "Publicar agora": "Publish now",
  "Publicação agendada": "Post scheduled",
  "Suas contas": "Your accounts",
  "Remover": "Remove",
  "Nenhuma conta conectada ainda. Escolha um provedor abaixo.": "No accounts connected yet. Choose a provider below.",
  "Publicação interna (APIs oficiais)": "Built-in publishing (official APIs)",
  "Publicação externa (opcional)": "External publishing (optional)",
  "Conectar": "Connect",
  "Nome da conta": "Account name",
  "Rede": "Network",
  "Salvar": "Save",
  "qualquer": "any",
  "Posts agendados e publicados": "Scheduled and published posts",
  "Nenhuma publicação agendada.": "No scheduled posts.",
  "Renderize um corte 9:16 e clique em Agendar para publicar nas suas contas.": "Render a 9:16 clip and click Schedule to publish to your accounts.",
  "YouTube (API oficial)": "YouTube (official API)",
  "Facebook Reels (API oficial)": "Facebook Reels (official API)",
  "Instagram Reels (API oficial)": "Instagram Reels (official API)",
  "TikTok (API oficial)": "TikTok (official API)",
  "Postso / Postiz (externo)": "Postso / Postiz (external)",
  "Webhook (externo)": "Webhook (external)",
  "Crie um app no Google Cloud (YouTube Data API v3). Apps não verificados publicam como privado.": "Create an app in Google Cloud (YouTube Data API v3). Unverified apps publish as private.",
  "Publica Reels na Página. Exige app da Meta com as permissões aprovadas (ou conta de teste).": "Publishes Reels to the Page. Requires a Meta app with approved permissions (or a test account).",
  "O Instagram baixa o vídeo de uma URL pública, então o Cutso precisa estar acessível por HTTPS.": "Instagram downloads the video from a public URL, so Cutso must be reachable over HTTPS.",
  "Enquanto o app não passa na auditoria do TikTok, os posts saem como privados (SELF_ONLY). Para publicar em público antes disso, use um provedor externo.": "Until the app passes TikTok's audit, posts are published as private (SELF_ONLY). To publish publicly before that, use an external provider.",
  "Deixa o Postso cuidar da publicação nas redes que você já conectou lá.": "Lets Postso handle publishing to the networks you already connected there.",
  "Faz POST multipart com o campo 'video' e os campos de texto title, description e network.": "Sends a multipart POST with the 'video' field and the text fields title, description and network.",
  "ID da Página": "Page ID",
  "Token de acesso da Página": "Page access token",
  "ID da conta Instagram (Business/Creator)": "Instagram account ID (Business/Creator)",
  "Token de acesso": "Access token",
  "URL da API": "API URL",
  "Chave de API": "API key",
  "ID da integração (canal)": "Integration ID (channel)",
  "URL do webhook": "Webhook URL",
  "Segredo (opcional, vai no cabeçalho X-Cutso-Secret)": "Secret (optional, sent in the X-Cutso-Secret header)",
  "OAuth com escopo youtube.upload": "OAuth with youtube.upload scope",
  "permissões pages_manage_posts, pages_read_engagement": "permissions pages_manage_posts, pages_read_engagement",
  "permissões instagram_content_publish": "permissions instagram_content_publish",
  "escopos video.publish e video.upload": "scopes video.publish and video.upload",
  "ex.: https://app.guritso.qzz.io/api/public/v1": "e.g.: https://app.guritso.qzz.io/api/public/v1",
  "Servidor MCP (Model Context Protocol)": "MCP server (Model Context Protocol)",
  "↻ Atualizar conexões": "↻ Refresh connections",
  "Conecte o Claude.ai ou seu cliente MCP usando apenas a URL abaixo (": "Connect Claude.ai or your MCP client using just the URL below (",
  "com login do Cutso) ou gere um token Bearer manual para Claude Desktop, Cursor e Windsurf.": "with Cutso sign-in) or generate a manual Bearer token for Claude Desktop, Cursor and Windsurf.",
  "Endpoint MCP (Streamable HTTP + OAuth 2.1 Auto-detect)": "MCP endpoint (Streamable HTTP + OAuth 2.1 auto-detect)",
  "Copiar URL": "Copy URL",
  "Gerar novo token de acesso MCP": "Generate new MCP access token",
  "Ex.: Claude Desktop, Cursor, Meu Agente": "E.g.: Claude Desktop, Cursor, My Agent",
  "Gerar token": "Generate token",
  "Copiar token": "Copy token",
  "Revogar": "Revoke",
  "Nenhum token MCP criado ainda.": "No MCP token created yet.",
  "Última ferramenta:": "Last tool:",
  "Desconectar": "Disconnect",
  "Nenhuma sessão MCP ativa no momento.": "No active MCP session right now.",
  "JSON de configuração do cliente MCP": "MCP client configuration JSON",
  "Copiar JSON": "Copy JSON",
  "Cookies do YouTube (cookies.txt)": "YouTube cookies (cookies.txt)",
  "Atualize seus cookies do YouTube no formato Netscape (": "Update your YouTube cookies in Netscape format (",
  ") ou cabeçalho": ") or a",
  "para ler duração real, legendas e vídeos restritos. Os cookies ficam salvos somente no servidor.": "header to read the real duration, captions and restricted videos. Cookies are stored on the server only.",
  "Estado atual:": "Current state:",
  "Configurado": "Configured",
  "Não configurado": "Not configured",
  "(usando cookies padrão públicos)": "(using default public cookies)",
  "Salvar cookies": "Save cookies",
  "Carregar arquivo cookies.txt": "Load cookies.txt file",
  "Remover cookies": "Remove cookies",
  "Transcrição e seleção de cortes": "Transcription and clip selection",
  "Transcrição do áudio:": "Audio transcription:",
  "Seleção de cortes:": "Clip selection:",
  "faster-whisper não está instalado no servidor — instale-o (veja o README) para transcrever o áudio.": "faster-whisper is not installed on the server — install it (see the README) to transcribe audio.",
  "Gemini AI ativo (usado só para escolher e titular os cortes).": "Gemini AI active (used only to choose and title the clips).",
  "Heurística local — defina GEMINI_API_KEY no servidor para usar o Gemini, ou envie os vídeos como rascunho para sua IA gerar via MCP.": "Local heuristic — set GEMINI_API_KEY on the server to use Gemini, or send videos as drafts for your AI to generate via MCP.",
  "SEU_TOKEN_MCP_AQUI": "YOUR_MCP_TOKEN_HERE",
  "Solicitação OAuth inválida": "Invalid OAuth request",
  "Voltar ao Cutso": "Back to Cutso",
  "Parâmetros inválidos": "Invalid parameters",
  "URL MCP copiada": "MCP URL copied",
  "JSON copiado": "JSON copied",
  "Token MCP copiado": "MCP token copied",
  "Token MCP criado": "MCP token created",
  "Token revogado": "Token revoked",
  "Sessão MCP desconectada": "MCP session disconnected",
  "Cole ou carregue o conteúdo do cookies.txt": "Paste or load the cookies.txt content",
  "Cookies atualizados no servidor": "Cookies updated on the server",
  "Cookies removidos": "Cookies removed",
  "Copiado": "Copied",
  "Não foi possível copiar automaticamente": "Could not copy automatically",
  "faça login": "Please sign in",
  "e-mail ou senha incorretos": "Incorrect email or password",
  "e-mail inválido ou senha com menos de 8 caracteres": "Invalid email, or password shorter than 8 characters",
  "cadastro fechado neste servidor": "Sign-ups are closed on this server",
  "e-mail já cadastrado": "Email already registered",
  "requisição bloqueada pela verificação de origem": "Request blocked by the origin check",
  "link inválido": "Invalid link",
  "informe um link http(s)": "Enter an http(s) link",
  "endereço de rede privada ou local não permitido": "Private or local network address not allowed",
  "arquivo ausente": "Missing file",
  "falha no upload": "Upload failed",
  "arquivo indisponível": "File unavailable",
  "erro ao gerar cortes": "Error generating clips",
  "o fim precisa ser maior que o início": "The end must be greater than the start",
  "fim precisa ser maior que o início": "The end must be greater than the start",
  "os tempos precisam estar dentro da duração do vídeo": "Times must be within the video duration",
  "erro ao renderizar": "Error rendering",
  "render ainda não está pronto": "Render is not ready yet",
  "tarefa não encontrada": "Task not found",
  "provedor desconhecido": "Unknown provider",
  "credenciais inválidas": "Invalid credentials",
  "renderize o corte antes de agendar": "Render the clip before scheduling",
  "conta não encontrada": "Account not found",
  "cookies inválidos": "Invalid cookies",
  "caminho de cookies inválido": "Invalid cookies path",
  "vídeo não encontrado": "Video not found",
  "corte não encontrado": "Clip not found",
  "corte não existe": "Clip does not exist",
  "render não encontrado": "Render not found",
  "envie ao menos um corte válido": "Send at least one valid clip",
  "conta ou provedor removido": "Account or provider removed",
  "arquivo do render não existe mais": "Render file no longer exists",
  "informe a URL do webhook": "Enter the webhook URL",
  "arquivo de vídeo não encontrado no servidor": "Video file not found on the server",
  "vídeo original não disponível": "Original video not available",
  "crop_x precisa estar entre 0.0 e 1.0": "crop_x must be between 0.0 and 1.0",
  "o arquivo de vídeo não está disponível no servidor; importe o vídeo novamente": "The video file is not available on the server; import the video again",
  "o vídeo original não está disponível no servidor (download falhou ou arquivo removido); importe o vídeo novamente antes de renderizar": "The original video is not available on the server (download failed or file removed); import the video again before rendering",
  "vídeo original não disponível no servidor; importe o vídeo novamente": "Original video not available on the server; import the video again",
  "processamento interrompido ao reiniciar o servidor": "Processing interrupted by a server restart",
  "render interrompido ao reiniciar o servidor": "Render interrupted by a server restart",
  "faster-whisper não está instalado no servidor": "faster-whisper is not installed on the server",
  "o vídeo não tem trilha de áudio utilizável": "The video has no usable audio track",
  "yt-dlp não está instalado no servidor": "yt-dlp is not installed on the server",
  "o yt-dlp terminou mas não gerou o arquivo (talvez acima de 250 MB)": "yt-dlp finished but produced no file (maybe above 250 MB)",
  "pergunta no início": "question at the start",
  "número no gancho": "number in the hook",
  "palavra forte no gancho": "strong word in the hook",
  "corresponde ao tema": "matches the topic",
  "termina em fim de frase": "ends on a full sentence",
  "trecho coeso e completo": "cohesive, complete passage",
  "selecionado via Gemini AI": "selected via Gemini AI",
  "divisão automática sem transcrição (edite os tempos ou gere via IA/MCP)": "automatic split without a transcript (edit the times or generate via AI/MCP)",
  "◷ Duração e quantidade de clipes": "◷ Clip length and count",
  "Quantidade máxima de clipes escolhidos": "Maximum number of clips",
  "Quantidade máxima de clipes": "Maximum number of clips",
  "Tamanho da legenda": "Caption size",
  "Pequena (compacta)": "Small (compact)",
  "Média (padrão)": "Medium (default)",
  "Grande (impacto)": "Large (bold)",
  "Legendas": "Captions",
  "Legenda Pequena": "Small caption",
  "Legenda Média": "Medium caption",
  "Legenda Grande": "Large caption",
  "Nenhuma conta conectada.": "No account connected.",
  "Escolha uma rede abaixo para conectar a primeira.": "Choose a network below to connect your first one.",
  "Clique em uma rede abaixo para adicionar outra conta ou gerencie suas conexões.": "Click a network below to add another account or manage your connections.",
  "0 de 1 conta": "0 of 1 account",
  "1 conta conectada": "1 connected account",
  "Conta conectada": "Account connected",
  "Conta removida": "Account removed",
  "Requisitos da API": "API requirements",
  "Informações": "Information",
  "Campos necessários:": "Required fields:",
  "Fechar": "Close",
  "Calendário": "Calendar",
  "Rascunhos": "Drafts",
  "+ Novo post": "+ New post",
  "Novo post agendado": "New scheduled post",
  "Vídeo renderizado": "Rendered video",
  "Renderize um corte 9:16 antes de agendar": "Render a 9:16 clip before scheduling",
  "Agendamento cancelado": "Schedule cancelled",
  "Anterior": "Previous",
  "Próximo": "Next",
  "Hoje": "Today",
  "Mês": "Month",
  "Semana": "Week",
  "DOM": "SUN",
  "SEG": "MON",
  "TER": "TUE",
  "QUA": "WED",
  "QUI": "THU",
  "SEX": "FRI",
  "SÁB": "SAT",
  "Nada agendado para este dia.": "Nothing scheduled for this day.",
  "Renderize um corte 9:16 e clique em + Novo post para publicar nas suas contas.": "Render a 9:16 clip and click + New post to publish to your accounts.",
  "Nenhum render pendente de agendamento. Renderize cortes em Exportados ou Cortar vídeo.": "No rendered clips waiting to be scheduled. Render clips in Exports or Cut video.",
  "Cookies do YouTube": "YouTube cookies",
  "— cole abaixo ou envie cookies.txt": "— paste below or upload cookies.txt",
  "Colar / Atualizar": "Paste / Update",
  "Enviar .txt": "Upload .txt",
  "Cole aqui o cookies.txt ou cabeçalho Cookie: ... (salva automaticamente ao colar)": "Paste cookies.txt or Cookie: ... header here (auto-saves on paste)",
  "Use a URL abaixo com OAuth auto-detect no Claude.ai ou gere um token Bearer.": "Use the URL below with OAuth auto-detect in Claude.ai or generate a Bearer token.",
  "Endpoint MCP (OAuth 2.1)": "MCP endpoint (OAuth 2.1)",
  "Gerar token Bearer": "Generate Bearer token",
  "Ex.: Claude Desktop, Cursor": "E.g.: Claude Desktop, Cursor",
  "Gerar": "Generate",
  "Configuração JSON e ferramentas MCP (13)": "JSON config and MCP tools (13)",
  "Configuração JSON e ferramentas MCP (18)": "JSON config and MCP tools (18)",
  "JSON do cliente": "Client JSON",
  "Transcrição:": "Transcription:",
  "Seleção de cortes:": "Clip selection:",
  "faster-whisper indisponível": "faster-whisper unavailable",
  "Heurística local / MCP": "Local heuristic / MCP",
  "IA para escolha de cortes": "AI for clip selection",
  "— configure Gemini, OpenAI, Claude, OpenRouter ou API compatível": "— configure Gemini, OpenAI, Claude, OpenRouter, or compatible API",
  "Ativo": "Active",
  "Testar": "Test",
  "Alterar": "Change",
  "Testando...": "Testing...",
  "Provedor": "Provider",
  "Modelo": "Model",
  "URL base da API (OpenAI-compatível)": "API base URL (OpenAI-compatible)",
  "Chave de API": "API key",
  "Deixe em branco para manter a chave atual": "Leave blank to keep the current key",
  "Cole sua API key aqui...": "Paste your API key here...",
  "Salvar IA": "Save AI",
  "IA configurada no servidor": "AI configured on server",
  "Configuração de IA removida": "AI configuration removed",
  "IA configurada": "Configured AI",
  "Compatível OpenAI (Groq, DeepSeek, etc.)": "OpenAI-compatible (Groq, DeepSeek, etc.)",
  "informe a chave de API do provedor": "enter the provider API key",
  "informe a URL base compatível com OpenAI": "enter the OpenAI-compatible base URL",
  "informe a chave de API para testar": "enter an API key to test",
  "configuração de IA inválida": "invalid AI configuration",
  "falha ao testar API de IA": "failed to test AI API",
  "Nenhuma chave de API de IA configurada": "No AI API key configured",
  "transcrição vazia no trecho selecionado para análise por IA": "empty transcript in the selected range for AI analysis",
  "Corte selecionado por IA": "AI-selected clip",
  "Postso / Postiz (completo)": "Postso / Postiz (complete)",
  "Conecte o Postso uma única vez com URL + chave de API para sincronizar todas as suas redes de lá.": "Connect Postso once with URL + API key to sync all your networks from there.",
  "Conectar e sincronizar": "Connect & sync",
  "Sincronizando...": "Syncing...",
  "↻ Sincronizar": "↻ Sync",
  "Limpar": "Clear",
  "selecione ao menos um canal do Postso": "select at least one Postso channel",
  "nenhum canal válido selecionado": "no valid channel selected",
  "nenhum canal do Postso selecionado para publicar": "no Postso channel selected to publish",
  "informe a Chave de API do Postso": "enter the Postso API key",
  "não foi possível conectar ao Postso": "could not connect to Postso",
  "não foi possível sincronizar os canais do Postso": "could not sync Postso channels",
  "Chave de API do Postso inválida ou sem permissão": "Invalid Postso API key or missing permission",
  "Nenhuma rede conectada encontrada neste workspace do Postso": "No connected networks found in this Postso workspace",
  "sincronização disponível apenas para Postso / Postiz": "sync is only available for Postso / Postiz",
  "falha ao sincronizar canais do Postso": "failed to sync Postso channels",
  "Renderizar todos": "Render all",
  "Não foi possível iniciar as renderizações": "Could not start renders",
  "Prévia 9:16": "9:16 preview",
  "O processamento e o vídeo aparecerão aqui.": "Processing status and video will appear here.",
  "Gerando prévia 9:16...": "Generating 9:16 preview...",
  "Atual": "Current",
  "Extra grande (máximo)": "Extra large (maximum)",
  "Legenda Extra Grande": "Extra large caption",
  "Título no vídeo": "Video title",
  "Sem título": "No title",
  "Com título": "With title",
  "Local do título": "Title position",
  "Topo": "Top",
  "Centro": "Center",
  "Embaixo": "Bottom",
  "Duração do título": "Title duration",
  "Vídeo todo": "Full video",
  "Apenas no começo (4s)": "Start only (4s)",
  "Sem título no vídeo": "No title on video",
  "Com título no vídeo": "Show title on video",
  "Título: Topo": "Title: Top",
  "Título: Centro": "Title: Center",
  "Título: Embaixo": "Title: Bottom",
  "Duração: Vídeo todo": "Duration: Full video",
  "Duração: Só no começo": "Duration: Start only",
  "Vídeo renderizado excluído": "Rendered video deleted",
  "Post removido": "Post removed",
  "Remover falhos": "Remove failed",
  "Posts falhos removidos": "Failed posts removed",
  "Fundo do título": "Title background",
  "Sem fundo": "No background",
  "Faixa escura (ponta a ponta)": "Dark bar (edge-to-edge)",
  "Faixa na cor da legenda": "Caption-colored bar",
  "Fundo: Nenhum": "Background: None",
  "Fundo: Faixa escura": "Background: Dark bar",
  "Fundo: Cor da legenda": "Background: Caption color",
  "Créditos discretos no rodapé": "Subtle footer credits",
  "Padrão: autor do vídeo": "Default: video author",
  "Pular transcrição (vídeo sem fala)": "Skip transcription (no speech video)",
  "Pular transcrição": "Skip transcription",
  "Pulando...": "Skipping...",
  "Pulando transcrição...": "Skipping transcription...",
  "transcrição pulada": "transcription skipped",
  "transcrição pulada pelo usuário": "transcription skipped by user",
  "créditos no rodapé": "footer credits",
  "Créditos (padrão: autor)": "Credits (default: author)",
  "Excluir corte": "Delete clip",
  "Corte excluído": "Clip deleted",
  "Ordem: Melhor nota": "Order: Top score",
  "Ordem: Cronológica": "Order: Chronological",
  "Configuração JSON e ferramentas MCP (21)": "JSON config and MCP tools (21)",
  "Configuração JSON e ferramentas MCP (24)": "JSON config and MCP tools (24)",
  "JSON do cliente (com suporte a prévia visual MCP Apps no Claude Web)": "Client JSON (with MCP Apps inline preview support in Claude Web)",
  "JSON do cliente (MCP Apps + MCP Tasks + long-poll)": "Client JSON (MCP Apps + MCP Tasks + long-poll)",
  "Rascunho salvo para MCP": "Draft saved for MCP"
};

  var SIDE = { esquerda: "left", direita: "right", centro: "center" };

  // [regex, (match) => texto em inglês]  — aplicados ao texto normalizado
  var PATTERNS = [
    [/^(\d+) cortes$/, function (m) { return m[1] + (m[1] === "1" ? " clip" : " clips"); }],
    [/^Início \((.+)\)$/, function (m) { return "Start (" + m[1] + ")"; }],
    [/^Fim \((.+)\)$/, function (m) { return "End (" + m[1] + ")"; }],
    [/^≈ (\d+) a (\d+) clipes$/, function (m) { return "≈ " + m[1] + " to " + m[2] + " clips"; }],
    [/^até (\d+) clipes \(≈ (\d+)\)$/, function (m) { return "up to " + m[1] + " clips (≈ " + m[2] + ")"; }],
    [/^Máx\. (\d+) clipes$/, function (m) { return "Max " + m[1] + " clips"; }],
    [/^Contas conectadas \((\d+)\)$/, function (m) { return "Connected accounts (" + m[1] + ")"; }],
    [/^(\d+) contas conectadas$/, function (m) { return m[1] + " connected accounts"; }],
    [/^Fila \((\d+)\)$/, function (m) { return "Queue (" + m[1] + ")"; }],
    [/^Cortes renderizados prontos para agendar \((\d+)\)$/, function (m) { return "Rendered clips ready to schedule (" + m[1] + ")"; }],
    [/^Rascunhos MCP \((\d+)\)$/, function (m) { return "MCP drafts (" + m[1] + ")"; }],
    [/^Último uso: (.+)$/, function (m) { return "Last used: " + m[1]; }],
    [/^Cortes sugeridos \((\d+)\)$/, function (m) { return "Suggested clips (" + m[1] + ")"; }],
    [/^Renderizar todos \(até (\d+)s\)$/, function (m) { return "Render all (up to " + m[1] + "s)"; }],
    [/^Vídeos renderizados \((\d+)\)$/, function (m) { return "Rendered videos (" + m[1] + ")"; }],
    [/^Tokens ativos \((\d+)\)$/, function (m) { return "Active tokens (" + m[1] + ")"; }],
    [/^Clientes conectados \((\d+)\)$/, function (m) { return "Connected clients (" + m[1] + ")"; }],
    [/^Ferramentas disponíveis no MCP \((\d+)\)$/, function (m) { return "Tools available in MCP (" + m[1] + ")"; }],
    [/^(\d+) renderizações iniciadas$/, function (m) { return m[1] + " renders started"; }],
    [/^passa de (\d+) s \(Reels\)$/, function (m) { return "over " + m[1] + " s (Reels)"; }],
    [/^(\d+)% \((esquerda|direita|centro)\)$/, function (m) { return m[1] + "% (" + SIDE[m[2]] + ")"; }],
    [/^Transcrição \((\d+) trechos · fonte: (.+?)(?: · idioma: (.+))?\)$/, function (m) {
      var src = m[2] === "nenhuma" ? "none" : m[2];
      return "Transcript (" + m[1] + " segments · source: " + src + (m[3] ? " · language: " + m[3] : "") + ")";
    }],
    [/^Ver logs \((\d+)\)$/, function (m) { return "View logs (" + m[1] + ")"; }],
    [/^Ocultar logs \((\d+)\)$/, function (m) { return "Hide logs (" + m[1] + ")"; }],
    [/^(\d+) trechos \((.+)\)$/, function (m) { return m[1] + " segments (" + m[2] + ")"; }],
    [/^(\d+) cortes \((.+)\)$/, function (m) {
      var eng = m[2] === "Automático" ? "Automatic" : m[2] === "IA via MCP" ? "AI via MCP" : m[2];
      return m[1] + (m[1] === "1" ? " clip" : " clips") + " (" + eng + ")";
    }],
    [/^Token criado \((.+)\) — copie agora, não será exibido novamente:$/, function (m) {
      return "Token created (" + m[1] + ") — copy it now, it will not be shown again:";
    }],
    [/^Criado em (.+) · Último uso: (.+)$/, function (m) { return "Created on " + m[1] + " · Last used: " + m[2]; }],
    [/^· Visto em (.+)$/, function (m) { return "· Seen on " + m[1]; }],
    [/^cookies \((.*?)\)(?: · atualizado em (.+))?$/, function (m) {
      return "cookies (" + m[1] + ")" + (m[2] ? " · updated on " + m[2] : "");
    }],
    [/^erro (\d+)$/, function (m) { return "error " + m[1]; }],
    [/^Whisper local \((.+)\)$/, function (m) { return "Local Whisper (" + m[1] + ")"; }],
    [/^Whisper local ativo \(modelo (.+)\) — sem API externa\.$/, function (m) {
      return "Local Whisper active (model " + m[1] + ") — no external API.";
    }],
    [/^gerado via (.+)$/, function (m) { return "generated via " + m[1]; }],
    [/^foco: ([^;]+)$/, function (m) { return "focus: " + m[1]; }],
    [/^ritmo bom \(([\d.]+) palavras\/s\)$/, function (m) { return "good pace (" + m[1] + " words/s)"; }],
    [/^não foi possível baixar o vídeo: (.+)$/, function (m) { return "could not download the video: " + sub(m[1]); }],
    [/^o vídeo ainda está sendo processado \(status: (.+?)\)(?:; aguarde terminar)?$/, function (m) {
      return "the video is still being processed (status: " + m[1] + ")";
    }],
    [/^cada corte precisa ter start < end com pelo menos 2 segundos \(corte (\d+), duração do vídeo: (\d+)s\)$/, function (m) {
      return "each clip needs start < end with at least 2 seconds (clip " + m[1] + ", video duration: " + m[2] + "s)";
    }],
    [/^o corte tem ([\d.]+)s e o limite é (\d+)s \(Reels do Instagram\/Facebook\)$/, function (m) {
      return "the clip is " + m[1] + "s long and the limit is " + m[2] + "s (Instagram/Facebook Reels)";
    }],
    [/^o corte tem ([\d.]+)s e o limite configurado é (\d+)s$/, function (m) {
      return "the clip is " + m[1] + "s long and the configured limit is " + m[2] + "s";
    }],
    [/^Versões anteriores \((\d+)\)$/, function (m) {
      return "Previous versions (" + m[1] + ")";
    }],
    [/^mode inválido: (.+)$/, function (m) { return "invalid mode: " + m[1]; }],
    [/^caption_style inválido: (.+)$/, function (m) { return "invalid caption_style: " + m[1]; }],
    [/^caption_size inválido: (.+)$/, function (m) { return "invalid caption_size: " + m[1]; }],
    [/^title_position inválido: (.+)$/, function (m) { return "invalid title_position: " + m[1]; }],
    [/^title_duration inválido: (.+)$/, function (m) { return "invalid title_duration: " + m[1]; }],
    [/^title_background inválido: (.+)$/, function (m) { return "invalid title_background: " + m[1]; }],
    [/^idioma inválido: (.+)$/, function (m) { return "invalid language: " + m[1]; }],
    [/^transcrição local falhou: (.+?)( — usando legendas do YouTube)?$/, function (m) {
      return "local transcription failed: " + sub(m[1]) + (m[2] ? " — using YouTube captions" : "");
    }],
    [/^falha ao extrair o áudio: (.+)$/, function (m) { return "failed to extract audio: " + sub(m[1]); }],
    [/^a transcrição excedeu o tempo limite de (\d+)s$/, function (m) { return "the transcription exceeded the time limit of " + m[1] + "s"; }],
    [/^ffmpeg falhou: (.+)$/, function (m) { return "ffmpeg failed: " + m[1]; }],
    [/^os tempos precisam estar dentro (?:do vídeo|da duração do vídeo) \(0 a (\d+)s\)$/, function (m) {
      return "times must be within video duration (0 to " + m[1] + "s)";
    }],
    [/^corte (\d+): (.+)$/, function (m) { return "clip " + m[1] + ": " + sub(m[2]); }],
    [/^IA falhou: (.+?) \(usando modo automático\)$/, function (m) {
      return "AI failed: " + sub(m[1]) + " (using automatic mode)";
    }],
    [/^(\d+) canais$/, function (m) { return m[1] + (m[1] === "1" ? " channel" : " channels"); }],
    [/^(\d+) canais sincronizados$/, function (m) { return m[1] + (m[1] === "1" ? " synced channel" : " synced channels"); }],
    [/^(\d+) via Postso$/, function (m) { return m[1] + " via Postso"; }],
    [/^Postso conectado \((\d+) canais\)$/, function (m) {
      return "Postso connected (" + m[1] + (m[1] === "1" ? " channel)" : " channels)");
    }],
    [/^Postso sincronizado \((\d+) canais\)$/, function (m) {
      return "Postso synced (" + m[1] + (m[1] === "1" ? " channel)" : " channels)");
    }],
    [/^Canais do Postso \((\d+)\)$/, function (m) { return "Postso channels (" + m[1] + ")"; }],
    [/^API OK \((.+) · (\d+) ms\)$/, function (m) { return "API OK (" + m[1] + " · " + m[2] + " ms)"; }],
    [/^provedor de IA inválido: (.+)$/, function (m) { return "invalid AI provider: " + m[1]; }],
    [/^selecionado via (.+)$/, function (m) { return "selected via " + m[1]; }]
  ];

  var norm = function (s) { return String(s).replace(/\s+/g, " ").trim(); };
  // traduz um detalhe embutido em outra mensagem (ex.: o motivo de uma falha)
  function sub(text) { var t = lookup(text); return t === null ? text : t; }
  var has = Object.prototype.hasOwnProperty;

  function lookup(core) {
    if (has.call(EN, core)) return EN[core];
    for (var i = 0; i < PATTERNS.length; i++) {
      var m = core.match(PATTERNS[i][0]);
      if (m) return PATTERNS[i][1](m);
    }
    // "motivo A; motivo B" (razões dos cortes): traduz cada parte
    if (core.indexOf("; ") > 0) {
      var parts = core.split("; "), hit = false;
      var out = parts.map(function (p) {
        var t = has.call(EN, p) ? EN[p] : null;
        if (t === null) {
          for (var j = 0; j < PATTERNS.length; j++) {
            var mm = p.match(PATTERNS[j][0]);
            if (mm) { t = PATTERNS[j][1](mm); break; }
          }
        }
        if (t === null) return p;
        hit = true;
        return t;
      });
      if (hit) return out.join("; ");
    }
    return null;
  }

  /** Traduz uma string preservando espaços das pontas; devolve a mesma string se não houver tradução. */
  function tr(str) {
    if (lang === "pt" || typeof str !== "string") return str;
    var core = norm(str);
    if (!core) return str;
    var hit = lookup(core);
    if (hit === null) return str;
    var start = str.indexOf(str.trim());
    var lead = str.slice(0, Math.max(0, start));
    var trail = str.slice(Math.max(0, start) + str.trim().length);
    return lead + hit + trail;
  }

  var TEXT_SKIP = "script,style,textarea,pre,code,[data-no-i18n],.project-title,.user-email";
  var ATTR_SKIP = "[data-no-i18n],.project-title,.user-email";
  var ATTRS = ["placeholder", "title", "aria-label"];

  var textRec = new WeakMap(); // nó -> { src, out }
  var attrRec = new WeakMap(); // elemento -> { attr: { src, out } }

  function applyText(node) {
    var el = node.parentElement;
    if (!el || el.closest(TEXT_SKIP)) return;
    var cur = node.nodeValue;
    var rec = textRec.get(node);
    if (!rec || rec.out !== cur) {
      if (lang === "pt") return;
      rec = { src: cur, out: cur };
      textRec.set(node, rec);
    }
    var out = lang === "pt" ? rec.src : tr(rec.src);
    if (out !== node.nodeValue) node.nodeValue = out;
    rec.out = out;
  }

  function applyAttr(el, name) {
    if (!el.hasAttribute || !el.hasAttribute(name) || el.closest(ATTR_SKIP)) return;
    var recs = attrRec.get(el);
    if (!recs) { recs = {}; attrRec.set(el, recs); }
    var cur = el.getAttribute(name);
    var rec = recs[name];
    if (!rec || rec.out !== cur) {
      if (lang === "pt") return;
      rec = { src: cur, out: cur };
      recs[name] = rec;
    }
    var out = lang === "pt" ? rec.src : tr(rec.src);
    if (out !== el.getAttribute(name)) el.setAttribute(name, out);
    rec.out = out;
  }

  function applyTree(root) {
    if (!root) return;
    if (root.nodeType === 3) { applyText(root); return; }
    if (root.nodeType !== 1) return;
    var attrSel = ATTRS.map(function (a) { return "[" + a + "]"; }).join(",");
    ATTRS.forEach(function (a) { applyAttr(root, a); });
    root.querySelectorAll(attrSel).forEach(function (el) {
      ATTRS.forEach(function (a) { applyAttr(el, a); });
    });
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var n;
    while ((n = walker.nextNode())) applyText(n);
  }

  // ---- metadados da página
  var META_SEL = ["meta[name='description']", "meta[property='og:description']"];
  var META_EN = "Turns long videos into vertical (9:16) clips with captions and publishes or schedules them on social networks.";
  var metaOrig = null;
  function applyMeta() {
    document.documentElement.lang = lang === "en" ? "en" : "pt-BR";
    META_SEL.forEach(function (sel) {
      var el = document.querySelector(sel);
      if (!el) return;
      if (metaOrig === null) metaOrig = el.getAttribute("content") || "";
      el.setAttribute("content", lang === "en" ? META_EN : metaOrig);
    });
  }

  // ---- seletor PT | EN
  var CSS =
    ".lang-switch{display:inline-flex;border:1px solid var(--line,#242430);border-radius:999px;overflow:hidden;background:var(--bg-elev,#111116);margin-left:8px;vertical-align:middle}" +
    ".lang-switch button{all:unset;display:inline-block;cursor:pointer;padding:5px 11px;font-size:12px;font-weight:600;letter-spacing:.04em;color:var(--mut,#8f8fa3)}" +
    ".lang-switch button:hover{color:var(--fg,#f3f3f7)}" +
    ".lang-switch button.active{background:var(--acc,#a195ff);color:var(--acc-fg,#0b0b0e)}" +
    ".lang-switch button:focus-visible{outline:2px solid var(--acc,#a195ff);outline-offset:-2px}" +
    ".auth-card{position:relative}" +
    ".auth-card>.lang-switch{position:absolute;top:14px;right:14px;margin:0}";

  function makeSwitch() {
    var wrap = document.createElement("div");
    wrap.className = "lang-switch";
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", "Language");
    [["pt", "Português (Brasil)"], ["en", "English"]].forEach(function (pair) {
      var b = document.createElement("button");
      b.type = "button";
      b.dataset.lang = pair[0];
      b.textContent = pair[0].toUpperCase();
      b.title = pair[1];
      b.setAttribute("aria-pressed", String(pair[0] === lang));
      if (pair[0] === lang) b.className = "active";
      b.addEventListener("click", function () { setLang(pair[0]); });
      wrap.appendChild(b);
    });
    return wrap;
  }

  function ensureSwitches() {
    document.querySelectorAll(".topbar-actions,.auth-card").forEach(function (host) {
      if (!host.querySelector(":scope > .lang-switch")) host.appendChild(makeSwitch());
    });
  }

  function refreshSwitches() {
    document.querySelectorAll(".lang-switch button").forEach(function (b) {
      var on = b.dataset.lang === lang;
      b.className = on ? "active" : "";
      b.setAttribute("aria-pressed", String(on));
    });
  }

  function setLang(code) {
    if (SUPPORTED.indexOf(code) < 0 || code === lang) return;
    lang = code;
    try { localStorage.setItem(KEY, code); } catch (e) { /* ignora */ }
    applyMeta();
    applyTree(document.body);
    refreshSwitches();
  }

  function start() {
    var style = document.createElement("style");
    style.id = "i18n-style";
    style.textContent = CSS;
    document.head.appendChild(style);

    var mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var r = records[i];
        if (r.type === "childList") {
          for (var j = 0; j < r.addedNodes.length; j++) applyTree(r.addedNodes[j]);
        } else if (r.type === "characterData") {
          applyText(r.target);
        } else if (r.type === "attributes") {
          applyAttr(r.target, r.attributeName);
        }
      }
      ensureSwitches();
    });
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS
    });

    applyMeta();
    applyTree(document.body);
    ensureSwitches();
  }

  window.CutsoI18n = {
    tr: tr,
    lang: function () { return lang; },
    locale: function () { return lang === "en" ? "en-US" : "pt-BR"; },
    setLang: setLang
  };

  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start);
})();
