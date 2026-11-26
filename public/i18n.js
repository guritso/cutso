/* Cutso — UI localization (English primary, Português (Brasil), Español).
 *
 * - Default & primary language: English ("en"), with browser/Chrome auto-detection
 *   via navigator.languages / navigator.language when no manual choice is stored.
 * - Translates both UI source text (in app.js/providers.ts) and backend responses/errors/warnings.
 * - Preserves user content & logs untranslated: elements matching [data-no-i18n], .log-row,
 *   .project-title, .user-email, textarea, code, pre, script, style are skipped.
 */
(function () {
  "use strict";

  var KEY = "cutso_lang";
  var LIST = [
    { code: "en", short: "EN", name: "English", locale: "en-US", htmlLang: "en" },
    { code: "pt", short: "PT", name: "Português (Brasil)", locale: "pt-BR", htmlLang: "pt-BR" },
    { code: "es", short: "ES", name: "Español", locale: "es-ES", htmlLang: "es" }
  ];
  var SUPPORTED = LIST.map(function (l) { return l.code; });

  function getLangMeta(code) {
    for (var i = 0; i < LIST.length; i++) {
      if (LIST[i].code === code) return LIST[i];
    }
    return LIST[0];
  }

  function detect() {
    try {
      var saved = localStorage.getItem(KEY);
      if (SUPPORTED.indexOf(saved) >= 0) return saved;
    } catch (e) { /* storage unavailable */ }

    var rawList = [];
    if (typeof navigator !== "undefined") {
      if (Array.isArray(navigator.languages) && navigator.languages.length) {
        rawList = navigator.languages;
      } else if (navigator.language) {
        rawList = [navigator.language];
      }
    }
    for (var i = 0; i < rawList.length; i++) {
      var base = String(rawList[i] || "").trim().toLowerCase().split(/[-_]/)[0];
      if (base === "en") return "en";
      if (base === "pt") return "pt";
      if (base === "es") return "es";
    }
    return "en";
  }

  var lang = detect();

  // ---- English dictionary (translates PT-source strings in app.js & providers.ts -> EN) ----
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
    "A senha precisa ter pelo menos 8 caracteres.": "Password must be at least 8 characters.",
    "Entrando...": "Signing in...",
    "Criando conta...": "Creating account...",
    "Conta criada com sucesso": "Account created successfully",
    "Login realizado": "Signed in",
    "Não foi possível autenticar.": "Could not sign in.",
    "Erro na autenticação": "Authentication error",
    "Cole o link de um vídeo, live ou MP4 aqui...": "Paste a video, stream, or MP4 link here...",
    "Informe o link direto de um vídeo, live ou arquivo MP4.": "Enter the direct link to a video, livestream, or MP4 file.",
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
    "✂ Trecho do vídeo": "✂ Video range",
    "◎ O que procurar no vídeo?": "◎ What to look for in the video?",
    "◷ Duração e quantidade de clipes": "◷ Clip length and count",
    "▣ Estilo da legenda e visual": "▣ Caption style and look",
    "Duração automática indisponível sem cookies neste link; ajuste a duração total (s) ou": "Automatic duration is unavailable without cookies for this link; adjust total duration (s) or",
    "configure cookies.txt": "set up cookies.txt",
    "Duração real detectada:": "Actual duration detected:",
    "⚡ Viral": "⚡ Viral",
    "☺ Humor": "☺ Humor",
    "🎙 Podcast": "🎙 Podcast",
    "💡 Dicas": "💡 Tips",
    "🔥 Polêmicas": "🔥 Controversial",
    "✎ Escrever": "✎ Custom",
    "Ganchos curtos, perguntas e frases de impacto.": "Short hooks, questions, and punchy lines.",
    "Momentos descontraídos, reações e histórias leves.": "Lighthearted moments, reactions, and fun stories.",
    "Blocos narrativos completos de pergunta e resposta.": "Complete question-and-answer story blocks.",
    "Explicações práticas, passos e aprendizados.": "Practical explanations, steps, and takeaways.",
    "Opiniões fortes, contrastes e debates.": "Strong opinions, contrasts, and debates.",
    "Prioriza trechos com o tema ou instruções que você escrever.": "Prioritizes segments matching the topic or instructions you write.",
    "Ex.: momentos falando sobre vendas, IA ou bastidores...": "E.g.: moments about sales, AI, or behind the scenes...",
    "15 a 30 s": "15 to 30 s",
    "30 a 90 s": "30 to 90 s",
    "1 a 2 min": "1 to 2 min",
    "2 a 5 min": "2 to 5 min",
    "Personalizar": "Custom",
    "Mínimo (s)": "Minimum (s)",
    "Máximo (s)": "Maximum (s)",
    "Quantidade máxima de clipes escolhidos": "Maximum number of clips",
    "Quantidade máxima de clipes": "Maximum number of clips",
    "Enquadramento 9:16": "9:16 framing",
    "Enquadramento inteligente": "Smart framing",
    "Recortar ao centro (tela cheia)": "Crop to center (full screen)",
    "Inteiro com fundo desfocado": "Full frame with blurred background",
    "Tamanho da legenda": "Caption size",
    "Pequena (compacta)": "Small (compact)",
    "Média (padrão)": "Medium (default)",
    "Grande (impacto)": "Large (bold)",
    "Extra grande (máximo)": "Extra large (maximum)",
    "Legendas": "Captions",
    "Caixa alta": "Uppercase",
    "Amarelo viral": "Viral yellow",
    "Branco limpo": "Clean white",
    "Lavanda": "Lavender",
    "PALAVRA EM DESTAQUE": "HIGHLIGHTED WORD",
    "LEGENDA MINIMALISTA": "MINIMAL CAPTION",
    "ESTILO ESTÚDIO": "STUDIO STYLE",
    "Título no vídeo": "Video title",
    "Com título": "With title",
    "Local do título": "Title position",
    "Topo": "Top",
    "Centro": "Center",
    "Embaixo": "Bottom",
    "Duração do título": "Title duration",
    "Vídeo todo": "Full video",
    "Apenas no começo (4s)": "Start only (4s)",
    "Fundo do título": "Title background",
    "Sem fundo": "No background",
    "Faixa escura (ponta a ponta)": "Dark bar (edge-to-edge)",
    "Faixa na cor da legenda": "Caption-colored bar",
    "Créditos discretos no rodapé": "Subtle footer credits",
    "Padrão: autor do vídeo": "Default: video author",
    "Clipes estimados": "Estimated clips",
    "Trecho analisado": "Analyzed range",
    "Transcrição": "Transcription",
    "Motor na web": "Web engine",
    "Gemini AI ativo": "Gemini AI active",
    "Rascunho MCP / Heurística": "MCP draft / Heuristic",
    "Indisponível (instale faster-whisper)": "Unavailable (install faster-whisper)",
    "Pular transcrição (vídeo sem fala)": "Skip transcription (no-speech video)",
    "Abrir logs ao gerar": "Open logs when generating",
    "Salvar como rascunho (MCP)": "Save as draft (MCP)",
    "Cancelar": "Cancel",
    "Salvando rascunho...": "Saving draft...",
    "Criando rascunho...": "Creating draft...",
    "Enviando arquivo...": "Uploading file...",
    "Iniciando análise...": "Starting analysis...",
    "Rascunho salvo para MCP": "Draft saved for MCP",
    "Gerar agora na web": "Generate now on web",
    "Reanalisar": "Re-analyze",
    "Excluir": "Delete",
    "Rascunho pronto para sua IA via MCP": "Draft ready for your AI via MCP",
    "ID do vídeo:": "Video ID:",
    "· Foco:": "· Focus:",
    "· Duração alvo:": "· Target length:",
    "No seu cliente MCP, peça para a IA chamar": "In your MCP client, ask the AI to call",
    ", ler": ", read",
    "e enviar os cortes com": "and submit clips with",
    "(ou usar": "(or use",
    ").": ").",
    "O arquivo de vídeo original não está disponível no servidor, então os cortes não podem ser renderizados. Importe o vídeo novamente (link ou arquivo MP4/MOV).": "The original video file is not available on the server, so clips cannot be rendered. Re-import the video (link or MP4/MOV file).",
    "Analisando vídeo e preparando transcrição...": "Analyzing video and preparing transcription...",
    "Pular transcrição": "Skip transcription",
    "Pulando...": "Skipping...",
    "Pulando transcrição...": "Skipping transcription...",
    "Aviso:": "Warning:",
    "Este vídeo ainda não tem transcrição. Use \"Transcrever novamente\" ou cole uma transcrição manual abaixo (uma linha por frase, opcionalmente com": "This video has no transcript yet. Use \"Transcribe again\" or paste a manual transcript below (one line per sentence, optionally starting with",
    "no início) e salve.": "at the start) and save.",
    "Editar ou colar transcrição": "Edit or paste transcript",
    "[00:05] Frase inicial do vídeo...": "[00:05] Opening sentence of the video...",
    "Salvar transcrição": "Save transcript",
    "Transcrever novamente": "Transcribe again",
    "Gemini AI": "Gemini AI",
    "IA configurada": "Configured AI",
    "IA via MCP": "AI via MCP",
    "Automático": "Automatic",
    "Aguardando": "Waiting",
    "Aguardando análise concluir...": "Waiting for analysis to finish...",
    "Aguardando geração via MCP ou clique em 'Gerar agora na web'.": "Waiting for generation via MCP, or click 'Generate now on web'.",
    "Sem cortes encontrados para estes critérios.": "No clips found for these criteria.",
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
    "baixando o vídeo": "downloading video",
    "transcrevendo o áudio (Whisper)": "transcribing audio (Whisper)",
    "selecionando melhores trechos": "selecting best clips",
    "Gerando cortes...": "Generating clips...",
    "Cortes gerados": "Clips generated",
    "Transcrição atualizada": "Transcript updated",
    "Transcrição iniciada": "Transcription started",
    "Vídeo excluído": "Video deleted",
    "Início (s)": "Start (s)",
    "Fim (s)": "End (s)",
    "Descrição": "Description",
    "Hashtags": "Hashtags",
    "Recortar ao centro 9:16": "Crop to center 9:16",
    "Legenda Amarela": "Yellow caption",
    "Legenda Branca": "White caption",
    "Legenda Lavanda": "Lavender caption",
    "Legenda Pequena": "Small caption",
    "Legenda Média": "Medium caption",
    "Legenda Grande": "Large caption",
    "Legenda Extra Grande": "Extra large caption",
    "legendas": "captions",
    "caixa alta": "uppercase",
    "Sem título no vídeo": "No title on video",
    "Com título no vídeo": "Show title on video",
    "Título: Topo": "Title: Top",
    "Título: Centro": "Title: Center",
    "Título: Embaixo": "Title: Bottom",
    "Duração: Vídeo todo": "Duration: Full video",
    "Duração: Só no começo": "Duration: Start only",
    "Fundo: Nenhum": "Background: None",
    "Fundo: Faixa escura": "Background: Dark bar",
    "Fundo: Cor da legenda": "Background: Caption color",
    "créditos no rodapé": "footer credits",
    "Créditos (padrão: autor)": "Credits (default: author)",
    "Posição horizontal do recorte:": "Horizontal crop position:",
    "Salvar alterações": "Save changes",
    "Salvando...": "Saving...",
    "Salvo ✓": "Saved ✓",
    "Renderizar 9:16": "Render 9:16",
    "Excluir corte": "Delete clip",
    "Corte excluído": "Clip deleted",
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
    "Vídeo renderizado excluído": "Rendered video deleted",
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
    "Publicação externa (opcional)": "External publishing (optional)",
    "Conectar": "Connect",
    "Nome da conta": "Account name",
    "Rede": "Network",
    "Salvar": "Save",
    "Posts agendados e publicados": "Scheduled and published posts",
    "Nenhuma publicação agendada.": "No scheduled posts.",
    "Renderize um corte 9:16 e clique em + Novo post para publicar nas suas contas.": "Render a 9:16 clip and click + New post to publish to your accounts.",
    "YouTube (API oficial)": "YouTube (official API)",
    "Facebook Reels (API oficial)": "Facebook Reels (official API)",
    "Instagram Reels (API oficial)": "Instagram Reels (official API)",
    "TikTok (API oficial)": "TikTok (official API)",
    "Postso / Postiz (completo)": "Postso / Postiz (all-in-one)",
    "Postso / Postiz (externo)": "Postso / Postiz (external)",
    "Webhook (externo)": "Webhook (external)",
    "Crie um app no Google Cloud (YouTube Data API v3). Apps não verificados publicam como privado.": "Create a Google Cloud app (YouTube Data API v3). Unverified apps publish as private.",
    "Publica Reels na Página. Exige app da Meta com as permissões aprovadas (ou conta de teste).": "Publishes Reels to your Page. Requires a Meta app with approved permissions (or a test account).",
    "O Instagram baixa o vídeo de uma URL pública, então o Cutso precisa estar acessível por HTTPS.": "Instagram downloads the video from a public URL, so Cutso must be reachable over HTTPS.",
    "Enquanto o app não passa na auditoria do TikTok, os posts saem como privados (SELF_ONLY). Para publicar em público antes disso, use um provedor externo.": "Until the app passes TikTok's audit, posts are published as private (SELF_ONLY). To publish publicly sooner, use an external provider.",
    "Conecte o Postso uma única vez com URL + chave de API para sincronizar todas as suas redes de lá.": "Connect Postso once with URL + API key to sync all your connected networks from there.",
    "Faz POST multipart com o campo 'video' e os campos de texto title, description e network.": "Sends a multipart POST with the 'video' field and title, description, and network text fields.",
    "ID da Página": "Page ID",
    "Token de acesso da Página": "Page access token",
    "ID da conta Instagram (Business/Creator)": "Instagram account ID (Business/Creator)",
    "Token de acesso": "Access token",
    "URL da API": "API URL",
    "Chave de API": "API key",
    "URL do webhook": "Webhook URL",
    "Segredo (opcional, vai no cabeçalho X-Cutso-Secret)": "Secret (optional, sent in the X-Cutso-Secret header)",
    "OAuth com escopo youtube.upload": "OAuth with youtube.upload scope",
    "permissões pages_manage_posts, pages_read_engagement": "permissions pages_manage_posts, pages_read_engagement",
    "permissões instagram_content_publish": "permissions instagram_content_publish",
    "escopos video.publish e video.upload": "scopes video.publish and video.upload",
    "ex.: https://app.guritso.qzz.io/api/public/v1": "e.g.: https://app.guritso.qzz.io/api/public/v1",
    "Servidor MCP (Model Context Protocol)": "MCP server (Model Context Protocol)",
    "Use a URL abaixo com OAuth auto-detect no Claude.ai ou gere um token Bearer.": "Use the URL below with OAuth auto-detect in Claude.ai or generate a Bearer token.",
    "Endpoint MCP (OAuth 2.1)": "MCP endpoint (OAuth 2.1)",
    "Copiar URL": "Copy URL",
    "Gerar token Bearer": "Generate Bearer token",
    "Ex.: Claude Desktop, Cursor": "E.g.: Claude Desktop, Cursor",
    "Gerar": "Generate",
    "Copiar token": "Copy token",
    "Revogar": "Revoke",
    "Nenhum token MCP criado ainda.": "No MCP token created yet.",
    "Desconectar": "Disconnect",
    "Nenhuma sessão MCP ativa no momento.": "No active MCP session right now.",
    "Configuração JSON e ferramentas MCP (24)": "JSON config and MCP tools (24)",
    "JSON do cliente (MCP Apps + MCP Tasks + long-poll)": "Client JSON (MCP Apps + MCP Tasks + long-poll)",
    "Copiar JSON": "Copy JSON",
    "Cookies do YouTube": "YouTube cookies",
    "— cole abaixo ou envie cookies.txt": "— paste below or upload cookies.txt",
    "Colar / Atualizar": "Paste / Update",
    "Enviar .txt": "Upload .txt",
    "Cole aqui o cookies.txt ou cabeçalho Cookie: ... (salva automaticamente ao colar)": "Paste cookies.txt or Cookie: ... header here (auto-saves on paste)",
    "Configurado": "Configured",
    "Não configurado": "Not configured",
    "Salvar cookies": "Save cookies",
    "Remover cookies": "Remove cookies",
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
    "Deixe em branco para manter a chave atual": "Leave blank to keep the current key",
    "Cole sua API key aqui...": "Paste your API key here...",
    "Salvar IA": "Save AI",
    "IA configurada no servidor": "AI configured on server",
    "Configuração de IA removida": "AI configuration removed",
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
    "Cole ou carregue o conteúdo do cookies.txt": "Paste or load cookies.txt content",
    "Cookies atualizados no servidor": "Cookies updated on server",
    "Cookies removidos": "Cookies removed",
    "Copiado": "Copied",
    "Não foi possível copiar automaticamente": "Could not copy automatically",
    "faça login": "Please sign in",
    "Nenhuma conta conectada.": "No accounts connected.",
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
    "Post removido": "Post removed",
    "Remover falhos": "Remove failed",
    "Posts falhos removidos": "Failed posts removed",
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
    "Nenhum render pendente de agendamento. Renderize cortes em Exportados ou Cortar vídeo.": "No rendered clips waiting to be scheduled. Render clips in Exports or Cut video.",
    "Conectar e sincronizar": "Connect & sync",
    "Sincronizando...": "Syncing...",
    "↻ Sincronizar": "↻ Sync",
    "Limpar": "Clear",
    "Renderizar todos": "Render all",
    "Não foi possível iniciar as renderizações": "Could not start renders",
    "Prévia 9:16": "9:16 preview",
    "O processamento e o vídeo aparecerão aqui.": "Processing status and video will appear here.",
    "Gerando prévia 9:16...": "Generating 9:16 preview...",
    "Atual": "Current",
    "Ordem: Melhor nota": "Order: Top score",
    "Ordem: Cronológica": "Order: Chronological",
    "OpenAI-compatible (Groq, DeepSeek, etc.)": "OpenAI-compatible (Groq, DeepSeek, etc.)",
    "Erro": "Error",
    "Página não encontrada": "Page not found",
    "O endereço acessado não existe no Cutso.": "The requested page does not exist in Cutso.",
    "Não foi possível carregar": "Could not load",
    "← Voltar para Cortar vídeo": "← Back to Cut video",
    "Modo manutenção ativo": "Maintenance mode active",
    "Pronto para atualizar": "Ready to update",
    "Operação normal": "Normal operation",
    "Novos envios pausados": "New uploads paused",
    "Pode reiniciar o servidor com segurança": "You can restart the server safely",
    "Gerenciar": "Manage",
    "Desativar": "Disable",
    "Atualização e manutenção do servidor": "Server updates & maintenance",
    "Bloqueia novos envios e renders enquanto as tarefas em andamento finalizam. Ao reiniciar o servidor, etapas já concluídas (download, transcrição e renders na fila) são retomadas automaticamente.": "Blocks new uploads and renders while active tasks finish. On server restart, already-completed stages (download, transcription, and queued renders) resume automatically.",
    "Ativar modo manutenção": "Enable maintenance mode",
    "Desativar modo manutenção": "Disable maintenance mode",
    "Bloqueado por CUTSO_MAINTENANCE=1": "Locked by CUTSO_MAINTENANCE=1",
    "Modo manutenção ativado": "Maintenance mode enabled",
    "Modo manutenção desativado": "Maintenance mode disabled",
    "Administração": "Administration",
    "Acesso restrito": "Restricted access",
    "Esta área é exclusiva para administradores do site.": "This area is restricted to site administrators.",
    "Automática": "Automatic",
    "Indisponível": "Unavailable",
    "IA ativa": "AI active",
    "IA padrão do servidor": "Default server AI",
    "Usar minha chave": "Use my key",
    "Cadastros fechados por CUTSO_ALLOW_REGISTRATION=0": "Signups locked by CUTSO_ALLOW_REGISTRATION=0",
    "Cadastros abertos": "Signups open",
    "novos usuários entram com perfil padrão": "new users join with standard access",
    "Cadastros fechados": "Signups closed",
    "apenas usuários já criados podem entrar": "only existing users can sign in",
    "Bloqueado por ambiente": "Locked by environment",
    "Fechar cadastros": "Close signups",
    "Abrir cadastros": "Open signups",
    "Admin": "Admin",
    "Usuário": "User",
    "(você)": "(you)",
    "Tornar usuário": "Make user",
    "Tornar admin": "Make admin",
    "Confirmar remoção": "Confirm removal",
    "Perfil atualizado": "Role updated",
    "Chave Gemini (.env):": "Gemini key (.env):",
    "Cookies (.env):": "Cookies (.env):",
    "Configurada": "Configured",
    "Não definida": "Not set",
    "Não definido": "Not set",
    "admin access required": "Admin access required",
    "Cookies do YouTube não configurados": "YouTube cookies not configured",
    "Sem": "Without",
    ", o download ou a leitura automática da duração podem ser bloqueados pelo YouTube neste servidor.": ", downloads or automatic duration detection may be blocked by YouTube on this server.",
    "Configurar cookies": "Set up cookies",
    "Duração automática indisponível neste link": "Automatic duration unavailable for this link",
    "— ajuste a duração total em segundos abaixo antes de gerar os clipes.": "— adjust the total duration in seconds below before generating clips.",
    "Duração automática indisponível; ajuste a duração total (s)": "Automatic duration unavailable; adjust total duration (s)",
    "ou": "or",
    "configure cookies.txt": "set up cookies.txt",
    "Acesso ao YouTube": "YouTube access",
    "Acesso ao YouTube não configurado": "YouTube access not configured",
    "Sem PO Token ativo no servidor nem": "Without an active server PO Token or",
    ", o download ou a leitura automática da duração podem ser bloqueados pelo YouTube.": ", downloads or automatic duration detection may be blocked by YouTube.",
    "Configurar acesso": "Configure access",
    "— cole abaixo ou envie cookies.txt (fallback se o servidor não tiver PO Token)": "— paste below or upload cookies.txt (fallback if the server has no PO Token)",
    "PO Token automático do servidor": "Automatic server PO Token",
    "(cookies pessoais opcionais como fallback)": "(personal cookies optional as fallback)",
    "PO Token automático + fallback pessoal": "Automatic PO Token + personal fallback",
    "Cookies padrão do servidor": "Default server cookies",
    "Cookies do servidor": "Server cookies",
    "Usar meus cookies (fallback)": "Use my cookies (fallback)",
    "O servidor já gera PO Tokens automaticamente. Só adicione seus cookies se precisar baixar vídeos restritos para sua conta.": "The server already generates PO Tokens automatically. Only add your cookies if you need to download videos restricted to your account.",
    "PO Token (bgutil):": "PO Token (bgutil):",
    "POT provider URL is not configured": "POT provider URL is not configured",
    "POT provider unreachable": "POT provider unreachable",
    "Cookies globais do YouTube": "Global YouTube cookies",
    "— defina um cookies.txt geral para todos os usuários": "— set a global cookies.txt for all users",
    "Substituir no painel": "Override in panel",
    "Usado automaticamente por todos os usuários como padrão do servidor (cookies pessoais continuam tendo prioridade se o usuário configurar).": "Used automatically by all users as the server default (personal cookies still take priority if a user configures them).",
    "Salvar cookies globais": "Save global cookies",
    "Cookies globais atualizados no servidor": "Global cookies updated on server",
    "Cookies globais removidos": "Global cookies removed",
    "transcrevendo o áudio": "transcribing audio",
    "automática": "automatic",
    "Análise": "Analysis",
    "Mídia": "Media",
    "Clipes": "Clips",
    "Na fila de download": "Queued for download",
    "Na fila de transcrição": "Queued for transcription",
    "Na fila de renderização": "Queued for rendering",
    "Aguardando vaga disponível na fila...": "Waiting for a free slot in the queue...",
    "Aguardando vaga na fila de renderização...": "Waiting for a free slot in the render queue...",
    "Renderizar todos automaticamente (apenas com IA)": "Auto-render all clips (AI only)",
    "Requer IA configurada (não executa em heurística ou rascunho).": "Requires configured AI (skipped in heuristic or draft mode).",
    "Configure uma IA nas Configurações ou no servidor para ativar": "Configure an AI provider in Settings or on the server to enable",
    "Prévias (Grid)": "Previews (Grid)",
    "Editor completo": "Full editor",
    "Expandir / Editar": "Expand / Edit",
    "Recolher prévia": "Collapse preview",
    "Renderizar": "Render",
    "Modo de exibição dos cortes": "Clips display mode",
    "Processamento simultâneo (filas)": "Concurrent processing (queues)",
    "Defina quantos downloads, transcrições (Whisper) e renderizações rodam ao mesmo tempo no servidor (1 a 16).": "Set how many downloads, transcriptions (Whisper), and renders run at once on the server (1 to 16).",
    "Salvar limites": "Save limits",
    "Downloads simultâneos": "Concurrent downloads",
    "Transcrições simultâneas (Whisper)": "Concurrent transcriptions (Whisper)",
    "Renderizações simultâneas": "Concurrent renders",
    "Limites de processamento atualizados": "Processing limits updated",
    "Ativo via .env": "Active via .env",
    "Ativo no painel": "Active in panel",
    "— defina provedor, modelo e chave padrão para todos os usuários": "— set default provider, model, and key for all users",
    "Usada automaticamente por todos os usuários que não configurarem uma chave pessoal. Usuários comuns veem apenas \"IA padrão do servidor\", sem acesso ao modelo ou chave.": "Used automatically for all users who have not configured a personal key. Standard users only see \"Default server AI\", with no access to the model or key.",
    "Provedor padrão": "Default provider",
    "Modelo padrão": "Default model",
    "Chave de API padrão": "Default API key",
    "Deixe em branco para manter a chave salva no painel": "Leave blank to keep the panel-saved key",
    "Cole a API key padrão do servidor...": "Paste the server default API key...",
    "Salvar IA padrão": "Save default AI",
    "IA padrão do servidor salva": "Server default AI saved",
    "IA padrão removida do painel": "Panel default AI removed",
    "Ativos:": "Active:",
    "Na fila:": "Queued:",
    "Renderizando...": "Rendering...",
    "Re-renderizar": "Re-render",
    "Não renderizado": "Not rendered",
    "Editar": "Edit",
    "Editar corte": "Edit clip",
    "1. Trecho": "1. Trim",
    "2. Visual": "2. Look",
    "3. Publicação": "3. Publish",
    "Escolha onde o corte começa e termina.": "Choose where the clip starts and ends.",
    "Início (segundos)": "Start (seconds)",
    "Fim (segundos)": "End (seconds)",
    "no vídeo:": "in video:",
    "Duração do corte": "Clip duration",
    "segundos": "seconds",
    "o fim precisa ser depois do início": "end must be after start",
    "Por que este trecho:": "Why this clip:",
    "Enquadramento": "Framing",
    "Enquadramento manual": "Manual framing",
    "No enquadramento inteligente, o recorte acompanha o rosto automaticamente.": "In smart framing, the crop follows the speaker automatically.",
    "No modo fundo desfocado, o vídeo inteiro aparece centralizado sem recorte lateral.": "In blurred background mode, the full video stays centered with no side crop.",
    "Legenda": "Captions",
    "Amarela": "Yellow",
    "Branca": "White",
    "Lavanda": "Lavender",
    "Pequena": "Small",
    "Média": "Medium",
    "Grande": "Large",
    "Extra Grande": "Extra Large",
    "Caixa alta": "Uppercase",
    "Topo": "Top",
    "Centro": "Center",
    "Embaixo": "Bottom",
    "Vídeo todo": "Full video",
    "Só no começo": "Start only",
    "Sem fundo": "No background",
    "Faixa escura": "Dark bar",
    "Cor da legenda": "Caption color",
    "Créditos": "Credits",
    "Textos usados no título sobre o vídeo e na publicação.": "Text used for the video title overlay and publishing.",
    "Mudanças no visual ou no tempo pedem nova renderização": "Look or timing changes require a new render",
    "Renderizado": "Rendered",
    "Prévia visual": "Visual preview",
    "Reproduzir prévia": "Play preview",
    "Exemplo de legenda aqui": "Sample caption text",
    "Título do corte": "Clip title",
    "Título aparece só nos primeiros 4s": "Title appears only in the first 4s",
    "Autor do vídeo": "Video author",
    "Reproduzir": "Play",
    "Pausar": "Pause",
    "Voltar 5 segundos": "Rewind 5 seconds",
    "Avançar 5 segundos": "Forward 5 seconds",
    "Silenciar": "Mute",
    "Ativar som": "Unmute",
    "Tela cheia": "Fullscreen",
    "Sair da tela cheia": "Exit fullscreen",
    "Renderize o corte 9:16 para liberar o agendamento e o download.": "Render the 9:16 clip to enable scheduling and download.",
    "Progresso do vídeo": "Video progress",
    "Ver aviso": "View warning"
  };

  var SIDE_EN = { esquerda: "left", direita: "right", centro: "center" };

  var EN_PATTERNS = [
    [/^(\d+) cortes$/, function (m) { return m[1] + (m[1] === "1" ? " clip" : " clips"); }],
    [/^Início \((.+)\)$/, function (m) { return "Start (" + m[1] + ")"; }],
    [/^Fim \((.+)\)$/, function (m) { return "End (" + m[1] + ")"; }],
    [/^até (\d+) clipes \(≈ (\d+)\)$/, function (m) { return "up to " + m[1] + " clips (≈ " + m[2] + ")"; }],
    [/^Máx\. (\d+) clipes$/, function (m) { return "Max " + m[1] + " clips"; }],
    [/^Contas conectadas \((\d+)\)$/, function (m) { return "Connected accounts (" + m[1] + ")"; }],
    [/^(\d+) contas conectadas$/, function (m) { return m[1] + " connected accounts"; }],
    [/^Fila \((\d+)\)$/, function (m) { return "Queue (" + m[1] + ")"; }],
    [/^Cortes renderizados prontos para agendar \((\d+)\)$/, function (m) { return "Rendered clips ready to schedule (" + m[1] + ")"; }],
    [/^Rascunhos MCP \((\d+)\)$/, function (m) { return "MCP drafts (" + m[1] + ")"; }],
    [/^Último uso: (.+)$/, function (m) { return "Last used: " + m[1]; }],
    [/^Cortes sugeridos \((\d+)\)$/, function (m) { return "Suggested clips (" + m[1] + ")"; }],
    [/^Vídeos renderizados \((\d+)\)$/, function (m) { return "Rendered videos (" + m[1] + ")"; }],
    [/^Tokens ativos \((\d+)\)$/, function (m) { return "Active tokens (" + m[1] + ")"; }],
    [/^Clientes conectados \((\d+)\)$/, function (m) { return "Connected clients (" + m[1] + ")"; }],
    [/^(\d+) renderizações iniciadas$/, function (m) { return m[1] + " renders started"; }],
    [/^(\d+)% \((esquerda|direita|centro)\)$/, function (m) { return m[1] + "% (" + SIDE_EN[m[2]] + ")"; }],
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
    [/^Cadastros e usuários \((\d+)\)$/, function (m) {
      return "Signups and users (" + m[1] + ")";
    }],
    [/^Usuário (.+) removido$/, function (m) {
      return "User " + m[1] + " removed";
    }],
    [/^cookies \((.*?)\)$/, function (m) { return "cookies (" + m[1] + ")"; }],
    [/^erro (\d+)$/, function (m) { return "error " + m[1]; }],
    [/^Whisper local \((.+)\)$/, function (m) { return "Local Whisper (" + m[1] + ")"; }],
    [/^Versões anteriores \((\d+)\)$/, function (m) { return "Previous versions (" + m[1] + ")"; }],
    [/^Anteriores \((\d+)\)$/, function (m) { return "Earlier (" + m[1] + ")"; }],
    [/^IA falhou: (.+?) \(usando modo automático\)$/, function (m) {
      return "AI failed: " + m[1] + " (using automatic mode)";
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
    [/^(\d+) (tarefa ativa|tarefas ativas)$/, function (m) { return m[1] + (m[1] === "1" ? " active task" : " active tasks"); }],
    [/^(\d+) (vídeo|vídeos)$/, function (m) { return m[1] + (m[1] === "1" ? " video" : " videos"); }],
    [/^(\d+) (render|renders)$/, function (m) { return m[1] + (m[1] === "1" ? " render" : " renders"); }],
    [/^(\d+) (vídeo|vídeos) · (\d+) (render|renders)$/, function (m) {
      return m[1] + (m[1] === "1" ? " video" : " videos") + " · " + m[3] + (m[3] === "1" ? " render" : " renders");
    }],
    [/^\((\d+) (vídeo|vídeos) · (\d+) (render|renders)\)$/, function (m) {
      return "(" + m[1] + (m[1] === "1" ? " video" : " videos") + " · " + m[3] + (m[3] === "1" ? " render" : " renders") + ")";
    }],
    [/^Ativo \((\d+) ms\)$/, function (m) { return "Active (" + m[1] + " ms)"; }],
    [/^Indisponível \((.+)\)$/, function (m) { return "Unavailable (" + m[1] + ")"; }],
    [/^PO Token OK \((\d+) ms\)$/, function (m) { return "PO Token OK (" + m[1] + " ms)"; }],
    [/^Na fila de (download|transcrição|renderização) \((\d+) de (\d+)\)$/, function (m) {
      var st = m[1] === "transcrição" ? "transcription" : m[1] === "renderização" ? "rendering" : "download";
      return "Queued for " + st + " (" + m[2] + " of " + m[3] + ")";
    }],
    [/^Na fila de (download|transcrição|renderização) \(posição (\d+)\)$/, function (m) {
      var st = m[1] === "transcrição" ? "transcription" : m[1] === "renderização" ? "rendering" : "download";
      return "Queued for " + st + " (position " + m[2] + ")";
    }],
    [/^Ativos: (\d+) · Na fila: (\d+)$/, function (m) {
      return "Active: " + m[1] + " · Queued: " + m[2];
    }],
    [/^queued for (download|transcription|render) \(position (\d+) of (\d+)\)$/, function (m) {
      return "Queued for " + m[1] + " (" + m[2] + " of " + m[3] + ")";
    }],
    [/^queued for (download|transcription|render)$/, function (m) {
      return "Queued for " + m[1];
    }],
    [/^Processando \((\d+)%\)$/, function (m) {
      return "Processing (" + m[1] + "%)";
    }]
  ];

  // ---- Portuguese dictionary (translates EN backend strings & OAuth view -> PT-BR) ----
  var PT = {
    "Subtitle language": "Idioma da legenda",
    "Keep the original language": "Manter o idioma original",
    "Portuguese": "Português",
    "English": "Inglês",
    "Spanish": "Espanhol",
    "French": "Francês",
    "German": "Alemão",
    "Italian": "Italiano",
    "Japanese": "Japonês",
    "Waiting for the MCP client to translate the subtitles.": "Aguardando a tradução das legendas pelo cliente MCP.",
    "No AI provider is configured. The original subtitles were kept.": "Nenhum provedor de IA configurado. As legendas originais foram mantidas.",
    "The translation API failed. The original subtitles were kept.": "Falha na API de tradução. As legendas originais foram mantidas.",
    "OpenAI-compatible (Groq, DeepSeek, etc.)": "Compatível OpenAI (Groq, DeepSeek, etc.)",
    "Authorize MCP client": "Autorizar cliente MCP",
    "Signed in as": "Conectado como",
    "Client:": "Cliente:",
    "Callback host:": "Host de callback:",
    "Scopes:": "Escopos:",
    "List drafts, videos, configurations, and transcripts": "Listar rascunhos, vídeos, configurações e transcrições",
    "Save AI-selected clips and trigger 9:16 renders": "Salvar cortes escolhidos pela IA e iniciar renderizações 9:16",
    "Schedule or publish rendered clips to connected accounts": "Agendar ou publicar cortes renderizados nas contas conectadas",
    "Authorize & continue": "Autorizar e continuar",
    "Deny": "Negar",
    "Authorizing...": "Autorizando...",
    "Invalid OAuth redirect target": "Destino de redirecionamento OAuth inválido",
    "Failed to authorize": "Falha ao autorizar",
    "request blocked by origin check": "requisição bloqueada pela verificação de origem",
    "please sign in": "faça login",
    "incorrect email or password": "e-mail ou senha incorretos",
    "Invalid email or password under 8 characters": "e-mail inválido ou senha com menos de 8 caracteres",
    "Registration is disabled on this server": "cadastro fechado neste servidor",
    "Email is already registered": "e-mail já cadastrado",
    "invalid URL": "link inválido",
    "enter a valid http(s) URL": "informe um link http(s) válido",
    "private or local network address not allowed": "endereço de rede privada ou local não permitido",
    "invalid parameters": "parâmetros inválidos",
    "missing file": "arquivo ausente",
    "upload failed": "falha no upload",
    "file unavailable": "arquivo indisponível",
    "transcription failed": "falha na transcrição",
    "could not skip transcription": "não foi possível pular a transcrição",
    "transcript is empty; no words to replace": "transcrição vazia; não há palavras para substituir",
    "error generating clips": "erro ao gerar cortes",
    "error saving clip": "erro ao salvar corte",
    "error rendering clip": "erro ao renderizar corte",
    "render is not ready yet": "render ainda não está pronto",
    "job not found": "tarefa não encontrada",
    "unknown provider": "provedor desconhecido",
    "invalid credentials": "credenciais inválidas",
    "could not sync Postso channels": "não foi possível sincronizar os canais do Postso",
    "account not found": "conta não encontrada",
    "sync is only available for Postso / Postiz": "sincronização disponível apenas para Postso / Postiz",
    "failed to sync Postso channels": "falha ao sincronizar canais do Postso",
    "render the clip before scheduling": "renderize o corte antes de agendar",
    "select at least one Postso channel": "selecione ao menos um canal do Postso",
    "invalid cookies": "cookies inválidos",
    "invalid cookies path": "caminho de cookies inválido",
    "invalid AI configuration": "configuração de IA inválida",
    "failed to test AI API": "falha ao testar API de IA",
    "invalid OAuth parameters": "parâmetros OAuth inválidos",
    "OAuth authorization failed": "falha na autorização OAuth",
    "invalid redirect_uri": "redirect_uri inválido",
    "internal error": "erro interno",
    "video not found": "vídeo não encontrado",
    "clip not found": "corte não encontrado",
    "render not found": "render não encontrado",
    "preparing download": "preparando o download",
    "downloading video": "baixando o vídeo",
    "extracting audio": "extraindo o áudio",
    "transcribing audio (Whisper)": "transcrevendo o áudio (Whisper)",
    "fetching YouTube captions": "buscando legendas do YouTube",
    "skipping transcription...": "pulando transcrição...",
    "selecting best clips": "selecionando melhores trechos",
    "draft saved for MCP": "rascunho salvo para MCP",
    "ready": "pronto",
    "rendering": "renderizando",
    "failed": "falhou",
    "preparing transcription": "preparando a transcrição",
    "skipped by user": "pulado pelo usuário",
    "Transcription skipped by user": "Transcrição pulada pelo usuário",
    "yt-dlp is not installed on the server": "yt-dlp não está instalado no servidor",
    "video file not found on server": "arquivo de vídeo não encontrado no servidor",
    "video file is not available on the server; import the video again": "o arquivo de vídeo não está disponível no servidor; importe o vídeo novamente",
    "original video is not available on the server; import the video again": "vídeo original não disponível no servidor; importe o vídeo novamente",
    "original video unavailable": "vídeo original indisponível",
    "No transcript available to send to AI; clips generated automatically.": "Sem transcrição disponível para enviar à IA; cortes gerados no modo automático.",
    "no transcript available to send to AI": "sem transcrição disponível para enviar à IA",
    "AI responded but returned no valid clips within the requested criteria": "a IA respondeu, mas não retornou cortes válidos para os critérios",
    "account or provider was removed": "conta ou provedor removido",
    "rendered file no longer exists": "arquivo do render não existe mais",
    "provide at least one valid clip": "envie ao menos um corte válido",
    "end must be greater than start": "o fim precisa ser maior que o início",
    "crop_x must be between 0.0 and 1.0": "crop_x precisa estar entre 0.0 e 1.0",
    "enter the provider API key": "informe a chave de API do provedor",
    "enter the OpenAI-compatible base URL": "informe a URL base compatível com OpenAI",
    "No AI API key configured": "Nenhuma chave de API de IA configurada",
    "empty transcript in the selected range for AI analysis": "transcrição vazia no trecho selecionado para análise por IA",
    "enter the Postso API key": "informe a Chave de API do Postso",
    "Invalid Postso API key or missing permission": "Chave de API do Postso inválida ou sem permissão",
    "No connected networks found in this Postso workspace": "Nenhuma rede conectada encontrada neste workspace do Postso",
    "no Postso channel selected to publish": "nenhum canal do Postso selecionado para publicar",
    "enter the webhook URL": "informe a URL do webhook",
    "faster-whisper is not installed on the server": "faster-whisper não está instalado no servidor",
    "video has no usable audio track": "o vídeo não tem trilha de áudio utilizável",
    "analysis failed": "análise falhou",
    "Could not download video: unknown error.": "Não foi possível baixar o vídeo: erro desconhecido.",
    "Private video — cannot download without authorized access.": "Vídeo privado — não é possível baixar sem acesso autorizado.",
    "Members-only video — configure cookies.txt from an account with access.": "Vídeo exclusivo para membros — configure um cookies.txt de uma conta com acesso.",
    "Age-restricted video — configure cookies.txt in Settings > YouTube Cookies.": "Vídeo com restrição de idade — configure cookies.txt em Configurações > Cookies do YouTube.",
    "YouTube required sign-in/anti-bot verification — configure or update your cookies.txt in Settings.": "O YouTube exigiu verificação de login/anti-bot — configure ou atualize seu cookies.txt em Configurações.",
    "Video is blocked in the server region.": "Vídeo bloqueado na região do servidor.",
    "Video not found (HTTP 404). Check that the URL is valid.": "Vídeo não encontrado (HTTP 404). Verifique se o link está correto.",
    "Video is unavailable or was removed on the source platform.": "Vídeo indisponível ou removido na plataforma de origem.",
    "Access denied while downloading video (HTTP 403) — try updating your cookies.txt.": "Acesso negado ao baixar o vídeo (HTTP 403) — tente atualizar seu cookies.txt.",
    "Rate limit exceeded on source platform (HTTP 429); try again shortly.": "Limite de requisições excedido na plataforma (HTTP 429); tente novamente em instantes.",
    "Unsupported URL for direct download.": "URL não suportada para download direto.",
    "Video exceeds the maximum download file size allowed on the server.": "O vídeo ultrapassa o tamanho máximo de download permitido no servidor.",
    "The download exceeded the server time limit.": "O download ultrapassou o limite de tempo do servidor.",
    "The server ran out of space while downloading the video.": "O servidor ficou sem espaço durante o download do vídeo.",
    "The source denied access to the video (HTTP 403).": "A plataforma de origem negou acesso ao vídeo (HTTP 403).",
    "opening hook question": "pergunta no início",
    "number in hook": "número no gancho",
    "strong hook word": "palavra forte no gancho",
    "matches topic": "corresponde ao tema",
    "ends on complete sentence": "termina em fim de frase",
    "cohesive complete passage": "trecho coeso e completo",
    "selected via Gemini AI": "selecionado via Gemini AI",
    "automatic time split without transcript (edit times or generate via AI/MCP)": "divisão automática sem transcrição (edite os tempos ou gere via IA/MCP)",
    "Imported from URL": "Importado por link",
    "Local file": "Arquivo local",
    "Server is in maintenance mode for an upcoming update; active tasks are finishing.": "O servidor está em modo manutenção para atualização; as tarefas em andamento estão finalizando.",
    "Server is shutting down for an update; please retry shortly.": "O servidor está sendo reiniciado para atualização; tente novamente em instantes.",
    "enabled must be a boolean": "enabled precisa ser booleano",
    "paused for server update; will resume on startup": "pausado para atualização do servidor; será retomado ao iniciar",
    "queued for automatic resume": "na fila para retomada automática",
    "resuming download after server restart": "retomando download após reinício do servidor",
    "resuming transcription after server restart": "retomando transcrição após reinício do servidor",
    "resuming clip selection after server restart": "retomando seleção de cortes após reinício do servidor",
    "publish interrupted by server restart — verify before retrying": "publicação interrompida pelo reinício do servidor — verifique antes de tentar novamente",
    "uploaded video file is no longer on disk after server restart": "o arquivo enviado não está mais em disco após o reinício do servidor",
    "source video missing after server restart": "vídeo original ausente após o reinício do servidor",
    "video file missing on disk after server restart": "arquivo de vídeo ausente em disco após o reinício do servidor",
    "Analysis started": "Análise iniciada",
    "Video media ready": "Mídia do vídeo pronta",
    "Obtaining video media...": "Obtendo mídia do vídeo...",
    "Failed to obtain video media": "Falha ao obter a mídia do vídeo",
    "Processing audio and captions...": "Processando áudio e legendas...",
    "Transcription skipped": "Transcrição pulada",
    "Transcript ready": "Transcrição pronta",
    "Continuing without transcript": "Continuando sem transcrição",
    "Selecting best clips...": "Selecionando melhores clipes...",
    "Clip selection completed": "Seleção de clipes concluída",
    "Ready": "Pronto",
    "Draft saved": "Rascunho salvo",
    "Processing failed": "Falha no processamento",
    "transcribing audio": "transcrevendo o áudio",
    "fetching captions": "buscando legendas",
    "captions loaded": "legendas carregadas",
    "resuming download": "retomando download",
    "resuming transcription": "retomando transcrição",
    "resuming clip selection": "retomando seleção de cortes",
    "queued": "na fila",
    "Could not download video.": "Não foi possível baixar o vídeo.",
    "Audio transcription failed.": "Falha na transcrição do áudio.",
    "Video processing failed.": "Falha ao processar o vídeo.",
    "Audio extraction failed.": "Falha ao extrair o áudio.",
    "Processing failed on server.": "Falha no processamento no servidor.",
    "Captions loaded automatically.": "Legendas carregadas automaticamente.",
    "Original video is unavailable on the server; import it again.": "O vídeo original não está disponível no servidor; importe novamente.",
    "Automatic processing warning.": "Aviso de processamento automático.",
    "Paste the direct link to a video, livestream, or media file.": "Cole o link direto de um vídeo, live ou arquivo de mídia.",
    "Paste the direct link to a video or livestream, not a channel or playlist.": "Cole o link direto de um vídeo ou live, não de um canal ou playlist.",
    "Could not load video from this URL.": "Não foi possível carregar o vídeo a partir deste link.",
    "This channel or livestream is currently offline.": "Este canal ou live está offline no momento.",
    "Unsupported URL or no video found at this link.": "Link não suportado ou nenhum vídeo encontrado neste endereço.",
    "Unsupported URL or video downloader is unavailable on this server.": "Link não suportado ou baixador de vídeos indisponível neste servidor.",
    "Video is unavailable or unsupported.": "Vídeo indisponível ou não suportado.",
    "Video not found or unavailable.": "Vídeo não encontrado ou indisponível.",
    "Video unavailable or invalid YouTube link.": "Vídeo indisponível ou link do YouTube inválido.",
    "Invalid thumbnail link": "Link de miniatura inválido",
    "Could not load thumbnail": "Não foi possível carregar a miniatura",
    "processing": "processando",
    "Waiting in download queue...": "Aguardando na fila de download...",
    "Waiting in transcription queue...": "Aguardando na fila de transcrição...",
    "Auto-render queued after AI selection": "Renderização automática colocada na fila após seleção com IA",
    "Auto-render skipped because clip selection fell back to automatic heuristic": "Renderização automática ignorada porque a seleção usou modo automático sem IA",
    "download_concurrency must be an integer between 1 and 16": "Downloads simultâneos deve ser um número inteiro entre 1 e 16",
    "transcribe_concurrency must be an integer between 1 and 16": "Transcrições simultâneas deve ser um número inteiro entre 1 e 16",
    "render_concurrency must be an integer between 1 and 16": "Renderizações simultâneas deve ser um número inteiro entre 1 e 16"
  };

  var PT_PATTERNS = [
    [/^selecting clips with (.+)$/, function (m) { return "escolhendo cortes com " + m[1]; }],
    [/^good pace \(([\d.]+) words\/s\)$/, function (m) { return "ritmo bom (" + m[1] + " palavras/s)"; }],
    [/^generated via (.+)$/, function (m) { return "gerado via " + m[1]; }],
    [/^selected via (.+)$/, function (m) { return "selecionado via " + m[1]; }],
    [/^focus: (.+)$/, function (m) { return "foco: " + m[1]; }],
    [/^ffmpeg failed: (.+)$/, function (m) { return "ffmpeg falhou: " + m[1]; }],
    [/^failed to extract audio: (.+)$/, function (m) { return "falha ao extrair o áudio: " + m[1]; }],
    [/^transcription timed out after (\d+)s$/, function (m) { return "a transcrição excedeu o tempo limite de " + m[1] + "s"; }],
    [/^local transcription failed: (.+?)( — using YouTube captions)?$/, function (m) {
      return "transcrição local falhou: " + sub(m[1]) + (m[2] ? " — usando legendas do YouTube" : "");
    }],
    [/^(.+?) returned no valid clips; generated clips using automatic mode\.$/, function (m) {
      return m[1] + " não retornou cortes válidos; cortes gerados no modo automático.";
    }],
    [/^(.+?) failed \((.+)\); generated clips using automatic mode\.$/, function (m) {
      return m[1] + " falhou (" + sub(m[2]) + "); cortes gerados no modo automático.";
    }],
    [/^IA falhou: (.+?) \(usando modo automático\)$/, function (m) {
      return "IA falhou: " + sub(m[1]) + " (usando modo automático)";
    }],
    [/^Could not download video: (.+)$/, function (m) { return "Não foi possível baixar o vídeo: " + sub(m[1]); }],
    [/^missing: (.+)$/, function (m) { return "faltando: " + m[1]; }],
    [/^timestamps must stay within video duration(?: \((.+)\))?$/, function (m) {
      return "os tempos precisam estar dentro da duração do vídeo" + (m[1] ? " (" + m[1] + ")" : "");
    }],
    [/^times must stay within video duration \((.+)\)$/, function (m) {
      return "os tempos precisam estar dentro da duração do vídeo (" + m[1] + ")";
    }],
    [/^video is still being processed \(status: (.+?)\)(?:; wait for it to finish)?$/, function (m) {
      return "o vídeo ainda está sendo processado (status: " + m[1] + ")";
    }],
    [/^downloading video \((\d+)%\)$/, function (m) {
      return "baixando o vídeo (" + m[1] + "%)";
    }],
    [/^transcribing audio \((\d+)%\)$/, function (m) {
      return "transcrevendo o áudio (" + m[1] + "%)";
    }],
    [/^queued for (download|transcription|render) \(position (\d+) of (\d+)\)$/, function (m) {
      var st = m[1] === "transcription" ? "transcrição" : m[1] === "render" ? "renderização" : "download";
      return "na fila de " + st + " (posição " + m[2] + " de " + m[3] + ")";
    }],
    [/^queued for (download|transcription|render)$/, function (m) {
      var st = m[1] === "transcription" ? "transcrição" : m[1] === "render" ? "renderização" : "download";
      return "na fila de " + st;
    }]
  ];

  // ---- Spanish dictionary (translates both PT UI strings and EN backend strings -> ES) ----
  var ES = {
    "Subtitle language": "Idioma de los subtítulos",
    "Keep the original language": "Mantener el idioma original",
    "Portuguese": "Portugués",
    "English": "Inglés",
    "Spanish": "Español",
    "French": "Francés",
    "German": "Alemán",
    "Italian": "Italiano",
    "Japanese": "Japonés",
    "Waiting for the MCP client to translate the subtitles.": "Esperando a que el cliente MCP traduzca los subtítulos.",
    "No AI provider is configured. The original subtitles were kept.": "No hay ningún proveedor de IA configurado. Se conservaron los subtítulos originales.",
    "The translation API failed. The original subtitles were kept.": "Falló la API de traducción. Se conservaron los subtítulos originales.",
    "Cortes": "Clips",
    "Cortar vídeo": "Cortar video",
    "Editor": "Editor",
    "Exportados": "Exportados",
    "Publicar": "Publicar",
    "Agenda": "Agenda",
    "Contas": "Cuentas",
    "Sistema": "Sistema",
    "Configurações": "Configuración",
    "Sair": "Cerrar sesión",
    "← Voltar": "← Volver",
    "MCP & Cookies": "MCP y Cookies",
    "Entrar": "Iniciar sesión",
    "Gerar clipes": "Generar clips",
    "Vídeo": "Video",
    "Contas conectadas": "Cuentas conectadas",
    "Agenda de publicações": "Agenda de publicaciones",
    "Configurações (MCP & Cookies)": "Configuración (MCP y Cookies)",
    "Autorizar conexão MCP": "Autorizar conexión MCP",
    "Conexão MCP (OAuth):": "Conexión MCP (OAuth):",
    "entre no Cutso para autorizar": "inicia sesión en Cutso para autorizar",
    "Cliente MCP": "Cliente MCP",
    "Criar conta ou entrar": "Crear cuenta o iniciar sesión",
    "Entrar no workspace": "Entrar al espacio de trabajo",
    "Entre com seu e-mail e senha ou crie uma nova conta para acessar o studio.": "Inicia sesión con tu correo y contraseña, o crea una cuenta nueva para acceder al estudio.",
    "Entre com seu e-mail e senha cadastrados.": "Inicia sesión con tu correo y contraseña registrados.",
    "E-mail": "Correo electrónico",
    "Senha": "Contraseña",
    "voce@exemplo.com": "tu@ejemplo.com",
    "mínimo 8 caracteres": "mínimo 8 caracteres",
    "Criar conta": "Crear cuenta",
    "Informe um e-mail válido.": "Ingresa un correo electrónico válido.",
    "A senha precisa ter pelo menos 8 caracteres.": "La contraseña debe tener al menos 8 caracteres.",
    "Entrando...": "Iniciando sesión...",
    "Criando conta...": "Creando cuenta...",
    "Conta criada com sucesso": "Cuenta creada con éxito",
    "Login realizado": "Sesión iniciada",
    "Não foi possível autenticar.": "No se pudo iniciar sesión.",
    "Erro na autenticação": "Error de autenticación",
    "Cole o link de um vídeo, live ou MP4 aqui...": "Pega el enlace de un video, directo o MP4 aquí...",
    "Informe o link direto de um vídeo, live ou arquivo MP4.": "Ingresa el enlace directo de un video, directo o archivo MP4.",
    "Enviar arquivo": "Subir archivo",
    "Gerar cortes agora ›": "Generar clips ahora ›",
    "Clipe apenas conteúdo seu ou autorizado · Gere na web ou salve como rascunho para sua IA via MCP": "Recorta solo contenido tuyo o autorizado · Genera en la web o guarda como borrador para tu IA vía MCP",
    "Seus clipes": "Tus clips",
    "Todos": "Todos",
    "Prontos": "Listos",
    "Rascunhos MCP": "Borradores MCP",
    "Erros": "Errores",
    "Buscar vídeos...": "Buscar videos...",
    "Mais recente": "Más reciente",
    "Mais cortes": "Más clips",
    "Maior duração": "Mayor duración",
    "↻ Atualizar": "↻ Actualizar",
    "Cole um link ou envie um arquivo de vídeo": "Pega un enlace o sube un archivo de video",
    "Informe um link http(s) válido": "Ingresa un enlace http(s) válido",
    "Carregando informações do vídeo...": "Cargando información del video...",
    "Arquivo local": "Archivo local",
    "Local file": "Archivo local",
    "Link externo": "Enlace externo",
    "Imported from URL": "Importado por enlace",
    "Nenhum vídeo encontrado neste filtro.": "No se encontraron videos con este filtro.",
    "Nenhum vídeo analisado ainda.": "Ningún video analizado aún.",
    "Cole um link acima ou envie um arquivo MP4/MOV para gerar cortes 9:16.": "Pega un enlace arriba o sube un archivo MP4/MOV para generar clips 9:16.",
    "Rascunho MCP": "Borrador MCP",
    "Falhou": "Falló",
    "Sem título": "Sin título",
    "Na fila": "En cola",
    "Baixando": "Descargando",
    "Transcrevendo": "Transcribiendo",
    "Selecionando cortes": "Seleccionando clips",
    "Processando": "Procesando",
    "Pronto": "Listo",
    "Concluído": "Completado",
    "Agendado": "Programado",
    "Publicando": "Publicando",
    "Publicado": "Publicado",
    "✂ Trecho do vídeo": "✂ Segmento del video",
    "◎ O que procurar no vídeo?": "◎ ¿Qué buscar en el video?",
    "◷ Duração e quantidade de clipes": "◷ Duración y cantidad de clips",
    "▣ Estilo da legenda e visual": "▣ Estilo de subtítulos y aspecto",
    "Duração automática indisponível sem cookies neste link; ajuste a duração total (s) ou": "La duración automática no está disponible sin cookies en este enlace; ajusta la duración total (s) o",
    "configure cookies.txt": "configura cookies.txt",
    "Duração real detectada:": "Duración real detectada:",
    "⚡ Viral": "⚡ Viral",
    "☺ Humor": "☺ Humor",
    "🎙 Podcast": "🎙 Podcast",
    "💡 Dicas": "💡 Consejos",
    "🔥 Polêmicas": "🔥 Polémicas",
    "✎ Escrever": "✎ Personalizado",
    "Ganchos curtos, perguntas e frases de impacto.": "Ganchos cortos, preguntas y frases de impacto.",
    "Momentos descontraídos, reações e histórias leves.": "Momentos divertidos, reacciones e historias ligeras.",
    "Blocos narrativos completos de pergunta e resposta.": "Bloques narrativos completos de pregunta y respuesta.",
    "Explicações práticas, passos e aprendizados.": "Explicaciones prácticas, pasos y aprendizajes.",
    "Opiniões fortes, contrastes e debates.": "Opiniones fuertes, contrastes y debates.",
    "Prioriza trechos com o tema ou instruções que você escrever.": "Prioriza fragmentos con el tema o instrucciones que escribas.",
    "Ex.: momentos falando sobre vendas, IA ou bastidores...": "Ej.: momentos hablando de ventas, IA o detrás de cámaras...",
    "15 a 30 s": "15 a 30 s",
    "30 a 90 s": "30 a 90 s",
    "1 a 2 min": "1 a 2 min",
    "2 a 5 min": "2 a 5 min",
    "Personalizar": "Personalizar",
    "Mínimo (s)": "Mínimo (s)",
    "Máximo (s)": "Máximo (s)",
    "Quantidade máxima de clipes escolhidos": "Cantidad máxima de clips",
    "Quantidade máxima de clipes": "Cantidad máxima de clips",
    "Enquadramento 9:16": "Encuadre 9:16",
    "Enquadramento inteligente": "Encuadre inteligente",
    "Recortar ao centro (tela cheia)": "Recortar al centro (pantalla completa)",
    "Inteiro com fundo desfocado": "Completo con fondo desenfocado",
    "Tamanho da legenda": "Tamaño de subtítulo",
    "Pequena (compacta)": "Pequeña (compacta)",
    "Média (padrão)": "Media (predeterminada)",
    "Grande (impacto)": "Grande (impacto)",
    "Extra grande (máximo)": "Extra grande (máximo)",
    "Legendas": "Subtítulos",
    "Caixa alta": "Mayúsculas",
    "Amarelo viral": "Amarillo viral",
    "Branco limpo": "Blanco limpio",
    "Lavanda": "Lavanda",
    "PALAVRA EM DESTAQUE": "PALABRA DESTACADA",
    "LEGENDA MINIMALISTA": "SUBTÍTULO MINIMALISTA",
    "ESTILO ESTÚDIO": "ESTILO ESTUDIO",
    "Título no vídeo": "Título en el video",
    "Com título": "Con título",
    "Local do título": "Posición del título",
    "Topo": "Arriba",
    "Centro": "Centro",
    "Embaixo": "Abajo",
    "Duração do título": "Duración del título",
    "Vídeo todo": "Todo el video",
    "Apenas no começo (4s)": "Solo al inicio (4s)",
    "Fundo do título": "Fondo del título",
    "Sem fundo": "Sin fondo",
    "Faixa escura (ponta a ponta)": "Franja oscura (de borde a borde)",
    "Faixa na cor da legenda": "Franja del color del subtítulo",
    "Créditos discretos no rodapé": "Créditos discretos al pie",
    "Padrão: autor do vídeo": "Predeterminado: autor del video",
    "Clipes estimados": "Clips estimados",
    "Trecho analisado": "Rango analizado",
    "Transcrição": "Transcripción",
    "Motor na web": "Motor en la web",
    "Gemini AI ativo": "Gemini AI activo",
    "Rascunho MCP / Heurística": "Borrador MCP / Heurística",
    "Indisponível (instale faster-whisper)": "No disponible (instala faster-whisper)",
    "Pular transcrição (vídeo sem fala)": "Omitir transcripción (video sin voz)",
    "Abrir logs ao gerar": "Abrir logs al generar",
    "Salvar como rascunho (MCP)": "Guardar como borrador (MCP)",
    "Cancelar": "Cancelar",
    "Salvando rascunho...": "Guardando borrador...",
    "Criando rascunho...": "Creando borrador...",
    "Enviando arquivo...": "Subiendo archivo...",
    "Iniciando análise...": "Iniciando análisis...",
    "Rascunho salvo para MCP": "Borrador guardado para MCP",
    "Gerar agora na web": "Generar ahora en la web",
    "Reanalisar": "Reanalizar",
    "Excluir": "Eliminar",
    "Rascunho pronto para sua IA via MCP": "Borrador listo para tu IA vía MCP",
    "ID do vídeo:": "ID del video:",
    "· Foco:": "· Enfoque:",
    "· Duração alvo:": "· Duración objetivo:",
    "No seu cliente MCP, peça para a IA chamar": "En tu cliente MCP, pídele a la IA llamar",
    ", ler": ", leer",
    "e enviar os cortes com": "y enviar los clips con",
    "(ou usar": "(o usar",
    ").": ").",
    "O arquivo de vídeo original não está disponível no servidor, então os cortes não podem ser renderizados. Importe o vídeo novamente (link ou arquivo MP4/MOV).": "El archivo de video original no está disponible en el servidor, por lo que no se pueden renderizar los clips. Vuelve a importar el video (enlace o archivo MP4/MOV).",
    "Analisando vídeo e preparando transcrição...": "Analizando video y preparando transcripción...",
    "Pular transcrição": "Omitir transcripción",
    "Pulando...": "Omitiendo...",
    "Pulando transcrição...": "Omitiendo transcripción...",
    "Aviso:": "Aviso:",
    "Este vídeo ainda não tem transcrição. Use \"Transcrever novamente\" ou cole uma transcrição manual abaixo (uma linha por frase, opcionalmente com": "Este video aún no tiene transcripción. Usa \"Transcribir de nuevo\" o pega una transcripción manual abajo (una línea por frase, opcionalmente empezando con",
    "no início) e salve.": "al inicio) y guarda.",
    "Editar ou colar transcrição": "Editar o pegar transcripción",
    "[00:05] Frase inicial do vídeo...": "[00:05] Frase inicial del video...",
    "Salvar transcrição": "Guardar transcripción",
    "Transcrever novamente": "Transcribir de nuevo",
    "Gemini AI": "Gemini AI",
    "IA configurada": "IA configurada",
    "IA via MCP": "IA vía MCP",
    "Automático": "Automático",
    "Aguardando": "Esperando",
    "Aguardando análise concluir...": "Esperando a que finalice el análisis...",
    "Aguardando geração via MCP ou clique em 'Gerar agora na web'.": "Esperando generación vía MCP o haz clic en 'Generar ahora en la web'.",
    "Sem cortes encontrados para estes critérios.": "No se encontraron clips para estos criterios.",
    "Logs de processamento": "Logs de procesamiento",
    "Copiar logs": "Copiar logs",
    "Logs copiados": "Logs copiados",
    "Sem logs ainda.": "Sin logs todavía.",
    "Aguardando registros de execução...": "Esperando registros de ejecución...",
    "1. Download / Mídia": "1. Descarga / Video",
    "2. Transcrição": "2. Transcripción",
    "3. Escolha de clipes": "3. Selección de clips",
    "falha no download": "falló la descarga",
    "sem transcrição": "sin transcripción",
    "aguardando": "esperando",
    "rascunho MCP": "borrador MCP",
    "baixando o vídeo": "descargando el video",
    "transcrevendo o áudio (Whisper)": "transcribiendo el audio (Whisper)",
    "selecionando melhores trechos": "seleccionando mejores momentos",
    "Gerando cortes...": "Generando clips...",
    "Cortes gerados": "Clips generados",
    "Transcrição atualizada": "Transcripción actualizada",
    "Transcrição iniciada": "Transcripción iniciada",
    "Vídeo excluído": "Video eliminado",
    "Início (s)": "Inicio (s)",
    "Fim (s)": "Fin (s)",
    "Descrição": "Descripción",
    "Hashtags": "Hashtags",
    "Recortar ao centro 9:16": "Recortar al centro 9:16",
    "Legenda Amarela": "Subtítulo Amarillo",
    "Legenda Branca": "Subtítulo Blanco",
    "Legenda Lavanda": "Subtítulo Lavanda",
    "Legenda Pequena": "Subtítulo Pequeño",
    "Legenda Média": "Subtítulo Medio",
    "Legenda Grande": "Subtítulo Grande",
    "Legenda Extra Grande": "Subtítulo Extra Grande",
    "legendas": "subtítulos",
    "caixa alta": "mayúsculas",
    "Sem título no vídeo": "Sin título en el video",
    "Com título no vídeo": "Con título en el video",
    "Título: Topo": "Título: Arriba",
    "Título: Centro": "Título: Centro",
    "Título: Embaixo": "Título: Abajo",
    "Duração: Vídeo todo": "Duración: Todo el video",
    "Duração: Só no começo": "Duración: Solo al inicio",
    "Fundo: Nenhum": "Fondo: Ninguno",
    "Fundo: Faixa escura": "Fondo: Franja oscura",
    "Fundo: Cor da legenda": "Fondo: Color del subtítulo",
    "créditos no rodapé": "créditos al pie",
    "Créditos (padrão: autor)": "Créditos (predet.: autor)",
    "Posição horizontal do recorte:": "Posición horizontal del recorte:",
    "Salvar alterações": "Guardar cambios",
    "Salvando...": "Guardando...",
    "Salvo ✓": "Guardado ✓",
    "Renderizar 9:16": "Renderizar 9:16",
    "Excluir corte": "Eliminar clip",
    "Corte excluído": "Clip eliminado",
    "Baixar MP4": "Descargar MP4",
    "Agendar": "Programar",
    "Corte salvo": "Clip guardado",
    "Renderização iniciada": "Renderización iniciada",
    "Corte": "Clip",
    "Nenhum vídeo exportado ainda.": "Ningún video exportado aún.",
    "Abra um projeto em Cortar vídeo e clique em Renderizar 9:16.": "Abre un proyecto en Cortar video y haz clic en Renderizar 9:16.",
    "Ir para Cortar vídeo": "Ir a Cortar video",
    "Baixar": "Descargar",
    "Abrir": "Abrir",
    "Vídeo renderizado excluído": "Video renderizado eliminado",
    "Conecte uma conta primeiro": "Conecta una cuenta primero",
    "Agendar publicação": "Programar publicación",
    "Conta": "Cuenta",
    "Título": "Título",
    "Legenda": "Descripción",
    "Data e hora": "Fecha y hora",
    "Publicar agora": "Publicar ahora",
    "Publicação agendada": "Publicación programada",
    "Suas contas": "Tus cuentas",
    "Remover": "Quitar",
    "Nenhuma conta conectada ainda. Escolha um provedor abaixo.": "Ninguna cuenta conectada aún. Elige un proveedor abajo.",
    "Publicação externa (opcional)": "Publicación externa (opcional)",
    "Conectar": "Conectar",
    "Nome da conta": "Nombre de la cuenta",
    "Rede": "Red",
    "Salvar": "Guardar",
    "Posts agendados e publicados": "Publicaciones programadas y enviadas",
    "Nenhuma publicação agendada.": "Ninguna publicación programada.",
    "Renderize um corte 9:16 e clique em + Novo post para publicar nas suas contas.": "Renderiza un clip 9:16 y haz clic en + Nueva publicación para publicar en tus cuentas.",
    "YouTube (API oficial)": "YouTube (API oficial)",
    "Facebook Reels (API oficial)": "Facebook Reels (API oficial)",
    "Instagram Reels (API oficial)": "Instagram Reels (API oficial)",
    "TikTok (API oficial)": "TikTok (API oficial)",
    "Postso / Postiz (completo)": "Postso / Postiz (todo en uno)",
    "Postso / Postiz (externo)": "Postso / Postiz (externo)",
    "Webhook (externo)": "Webhook (externo)",
    "Crie um app no Google Cloud (YouTube Data API v3). Apps não verificados publicam como privado.": "Crea una app en Google Cloud (YouTube Data API v3). Las apps no verificadas publican en privado.",
    "Publica Reels na Página. Exige app da Meta com as permissões aprovadas (ou conta de teste).": "Publica Reels en la Página. Requiere una app de Meta con permisos aprobados (o cuenta de prueba).",
    "O Instagram baixa o vídeo de uma URL pública, então o Cutso precisa estar acessível por HTTPS.": "Instagram descarga el video desde una URL pública, así que Cutso debe estar accesible por HTTPS.",
    "Enquanto o app não passa na auditoria do TikTok, os posts saem como privados (SELF_ONLY). Para publicar em público antes disso, use um provedor externo.": "Mientras la app no pase la auditoría de TikTok, las publicaciones salen privadas (SELF_ONLY). Para publicar en público antes, usa un proveedor externo.",
    "Conecte o Postso uma única vez com URL + chave de API para sincronizar todas as suas redes de lá.": "Conecta Postso una sola vez con URL + clave de API para sincronizar todas tus redes desde allí.",
    "Faz POST multipart com o campo 'video' e os campos de texto title, description e network.": "Envía un POST multipart con el campo 'video' y los campos de texto title, description y network.",
    "ID da Página": "ID de la Página",
    "Token de acesso da Página": "Token de acceso de la Página",
    "ID da conta Instagram (Business/Creator)": "ID de cuenta de Instagram (Business/Creator)",
    "Token de acesso": "Token de acceso",
    "URL da API": "URL de la API",
    "Chave de API": "Clave de API",
    "URL do webhook": "URL del webhook",
    "Segredo (opcional, vai no cabeçalho X-Cutso-Secret)": "Secreto (opcional, se envía en la cabecera X-Cutso-Secret)",
    "OAuth com escopo youtube.upload": "OAuth con alcance youtube.upload",
    "permissões pages_manage_posts, pages_read_engagement": "permisos pages_manage_posts, pages_read_engagement",
    "permissões instagram_content_publish": "permisos instagram_content_publish",
    "escopos video.publish e video.upload": "alcances video.publish y video.upload",
    "ex.: https://app.guritso.qzz.io/api/public/v1": "ej.: https://app.guritso.qzz.io/api/public/v1",
    "Servidor MCP (Model Context Protocol)": "Servidor MCP (Model Context Protocol)",
    "Use a URL abaixo com OAuth auto-detect no Claude.ai ou gere um token Bearer.": "Usa la URL abajo con detección automática OAuth en Claude.ai o genera un token Bearer.",
    "Endpoint MCP (OAuth 2.1)": "Endpoint MCP (OAuth 2.1)",
    "Copiar URL": "Copiar URL",
    "Gerar token Bearer": "Generar token Bearer",
    "Ex.: Claude Desktop, Cursor": "Ej.: Claude Desktop, Cursor",
    "Gerar": "Generar",
    "Copiar token": "Copiar token",
    "Revogar": "Revocar",
    "Nenhum token MCP criado ainda.": "Ningún token MCP creado aún.",
    "Desconectar": "Desconectar",
    "Nenhuma sessão MCP ativa no momento.": "No hay ninguna sesión MCP activa en este momento.",
    "Configuração JSON e ferramentas MCP (24)": "Configuración JSON y herramientas MCP (24)",
    "JSON do cliente (MCP Apps + MCP Tasks + long-poll)": "JSON del cliente (MCP Apps + MCP Tasks + long-poll)",
    "Copiar JSON": "Copiar JSON",
    "Cookies do YouTube": "Cookies de YouTube",
    "— cole abaixo ou envie cookies.txt": "— pega abajo o sube cookies.txt",
    "Colar / Atualizar": "Pegar / Actualizar",
    "Enviar .txt": "Subir .txt",
    "Cole aqui o cookies.txt ou cabeçalho Cookie: ... (salva automaticamente ao colar)": "Pega aquí cookies.txt o la cabecera Cookie: ... (se guarda automáticamente al pegar)",
    "Configurado": "Configurado",
    "Não configurado": "No configurado",
    "Salvar cookies": "Guardar cookies",
    "Remover cookies": "Quitar cookies",
    "Transcrição:": "Transcripción:",
    "Seleção de cortes:": "Selección de clips:",
    "faster-whisper indisponível": "faster-whisper no disponible",
    "Heurística local / MCP": "Heurística local / MCP",
    "IA para escolha de cortes": "IA para selección de clips",
    "— configure Gemini, OpenAI, Claude, OpenRouter ou API compatível": "— configura Gemini, OpenAI, Claude, OpenRouter o API compatible",
    "Ativo": "Activo",
    "Testar": "Probar",
    "Alterar": "Cambiar",
    "Testando...": "Probando...",
    "Provedor": "Proveedor",
    "Modelo": "Modelo",
    "URL base da API (OpenAI-compatível)": "URL base de la API (compatible con OpenAI)",
    "Deixe em branco para manter a chave atual": "Déjalo vacío para mantener la clave actual",
    "Cole sua API key aqui...": "Pega tu clave de API aquí...",
    "Salvar IA": "Guardar IA",
    "IA configurada no servidor": "IA configurada en el servidor",
    "Configuração de IA removida": "Configuración de IA eliminada",
    "SEU_TOKEN_MCP_AQUI": "TU_TOKEN_MCP_AQUI",
    "Solicitação OAuth inválida": "Solicitud OAuth inválida",
    "Voltar ao Cutso": "Volver a Cutso",
    "Parâmetros inválidos": "Parámetros inválidos",
    "URL MCP copiada": "URL MCP copiada",
    "JSON copiado": "JSON copiado",
    "Token MCP copiado": "Token MCP copiado",
    "Token MCP criado": "Token MCP creado",
    "Token revogado": "Token revocado",
    "Sessão MCP desconectada": "Sesión MCP desconectada",
    "Cole ou carregue o conteúdo do cookies.txt": "Pega o carga el contenido de cookies.txt",
    "Cookies atualizados no servidor": "Cookies actualizadas en el servidor",
    "Cookies removidos": "Cookies eliminadas",
    "Copiado": "Copiado",
    "Não foi possível copiar automaticamente": "No se pudo copiar automáticamente",
    "faça login": "inicia sesión",
    "Nenhuma conta conectada.": "Ninguna cuenta conectada.",
    "Escolha uma rede abaixo para conectar a primeira.": "Elige una red abajo para conectar la primera.",
    "Clique em uma rede abaixo para adicionar outra conta ou gerencie suas conexões.": "Haz clic en una red abajo para agregar otra cuenta o gestiona tus conexiones.",
    "0 de 1 conta": "0 de 1 cuenta",
    "1 conta conectada": "1 cuenta conectada",
    "Conta conectada": "Cuenta conectada",
    "Conta removida": "Cuenta eliminada",
    "Requisitos da API": "Requisitos de la API",
    "Informações": "Información",
    "Campos necessários:": "Campos obligatorios:",
    "Fechar": "Cerrar",
    "Calendário": "Calendario",
    "Rascunhos": "Borradores",
    "+ Novo post": "+ Nueva publicación",
    "Novo post agendado": "Nueva publicación programada",
    "Vídeo renderizado": "Video renderizado",
    "Renderize um corte 9:16 antes de agendar": "Renderiza un clip 9:16 antes de programar",
    "Agendamento cancelado": "Programación cancelada",
    "Post removido": "Publicación eliminada",
    "Remover falhos": "Eliminar fallidas",
    "Posts falhos removidos": "Publicaciones fallidas eliminadas",
    "Anterior": "Anterior",
    "Próximo": "Siguiente",
    "Hoje": "Hoy",
    "Mês": "Mes",
    "Semana": "Semana",
    "DOM": "DOM",
    "SEG": "LUN",
    "TER": "MAR",
    "QUA": "MIÉ",
    "QUI": "JUE",
    "SEX": "VIE",
    "SÁB": "SÁB",
    "Nada agendado para este dia.": "Nada programado para este día.",
    "Nenhum render pendente de agendamento. Renderize cortes em Exportados ou Cortar vídeo.": "No hay renders pendientes de programar. Renderiza clips en Exportados o Cortar video.",
    "Conectar e sincronizar": "Conectar y sincronizar",
    "Sincronizando...": "Sincronizando...",
    "↻ Sincronizar": "↻ Sincronizar",
    "Limpar": "Limpiar",
    "Renderizar todos": "Renderizar todos",
    "Não foi possível iniciar as renderizações": "No se pudieron iniciar las renderizaciones",
    "Prévia 9:16": "Vista previa 9:16",
    "O processamento e o vídeo aparecerão aqui.": "El estado y el video aparecerán aquí.",
    "Gerando prévia 9:16...": "Generando vista previa 9:16...",
    "Atual": "Actual",
    "Ordem: Melhor nota": "Orden: Mejor puntuación",
    "Ordem: Cronológica": "Orden: Cronológico",
    "OpenAI-compatible (Groq, DeepSeek, etc.)": "Compatible con OpenAI (Groq, DeepSeek, etc.)",
    "Erro": "Error",
    "Página não encontrada": "Página no encontrada",
    "O endereço acessado não existe no Cutso.": "La dirección solicitada no existe en Cutso.",
    "Não foi possível carregar": "No se pudo cargar",
    "← Voltar para Cortar vídeo": "← Volver a Cortar video",
    // OAuth view & backend EN strings -> ES
    "Authorize MCP client": "Autorizar cliente MCP",
    "Signed in as": "Sesión iniciada como",
    "Client:": "Cliente:",
    "Callback host:": "Host de retorno:",
    "Scopes:": "Permisos:",
    "List drafts, videos, configurations, and transcripts": "Listar borradores, videos, configuraciones y transcripciones",
    "Save AI-selected clips and trigger 9:16 renders": "Guardar clips elegidos por IA e iniciar renderizaciones 9:16",
    "Schedule or publish rendered clips to connected accounts": "Programar o publicar clips renderizados en tus cuentas conectadas",
    "Authorize & continue": "Autorizar y continuar",
    "Deny": "Denegar",
    "Authorizing...": "Autorizando...",
    "Invalid OAuth redirect target": "Destino de redirección OAuth inválido",
    "Failed to authorize": "Error al autorizar",
    "request blocked by origin check": "solicitud bloqueada por verificación de origen",
    "please sign in": "inicia sesión",
    "incorrect email or password": "correo o contraseña incorrectos",
    "Invalid email or password under 8 characters": "correo inválido o contraseña menor de 8 caracteres",
    "Registration is disabled on this server": "el registro está deshabilitado en este servidor",
    "Email is already registered": "el correo ya está registrado",
    "invalid URL": "enlace inválido",
    "enter a valid http(s) URL": "ingresa una URL http(s) válida",
    "private or local network address not allowed": "dirección de red privada o local no permitida",
    "invalid parameters": "parámetros inválidos",
    "missing file": "archivo faltante",
    "upload failed": "error al subir",
    "file unavailable": "archivo no disponible",
    "transcription failed": "error en la transcripción",
    "could not skip transcription": "no se pudo omitir la transcripción",
    "transcript is empty; no words to replace": "la transcripción está vacía; no hay palabras para reemplazar",
    "error generating clips": "error al generar clips",
    "error saving clip": "error al guardar el clip",
    "error rendering clip": "error al renderizar el clip",
    "render is not ready yet": "el render aún no está listo",
    "job not found": "tarea no encontrada",
    "unknown provider": "proveedor desconocido",
    "invalid credentials": "credenciales inválidas",
    "could not sync Postso channels": "no se pudieron sincronizar los canales de Postso",
    "account not found": "cuenta no encontrada",
    "sync is only available for Postso / Postiz": "la sincronización solo está disponible para Postso / Postiz",
    "failed to sync Postso channels": "error al sincronizar canales de Postso",
    "render the clip before scheduling": "renderiza el clip antes de programar",
    "select at least one Postso channel": "selecciona al menos un canal de Postso",
    "invalid cookies": "cookies inválidas",
    "invalid cookies path": "ruta de cookies inválida",
    "invalid AI configuration": "configuración de IA inválida",
    "failed to test AI API": "error al probar la API de IA",
    "invalid OAuth parameters": "parámetros OAuth inválidos",
    "OAuth authorization failed": "error en la autorización OAuth",
    "invalid redirect_uri": "redirect_uri inválido",
    "internal error": "error interno",
    "video not found": "video no encontrado",
    "clip not found": "clip no encontrado",
    "render not found": "render no encontrado",
    "preparing download": "preparando la descarga",
    "downloading video": "descargando el video",
    "extracting audio": "extrayendo el audio",
    "transcribing audio (Whisper)": "transcribiendo el audio (Whisper)",
    "fetching YouTube captions": "obteniendo subtítulos de YouTube",
    "skipping transcription...": "omitiendo transcripción...",
    "selecting best clips": "seleccionando mejores momentos",
    "draft saved for MCP": "borrador guardado para MCP",
    "ready": "listo",
    "rendering": "renderizando",
    "failed": "falló",
    "preparing transcription": "preparando la transcripción",
    "skipped by user": "omitido por el usuario",
    "Transcription skipped by user": "Transcripción omitida por el usuario",
    "yt-dlp is not installed on the server": "yt-dlp no está instalado en el servidor",
    "video file not found on server": "archivo de video no encontrado en el servidor",
    "video file is not available on the server; import the video again": "el archivo de video no está disponible en el servidor; importa el video de nuevo",
    "original video is not available on the server; import the video again": "el video original no está disponible en el servidor; importa el video de nuevo",
    "original video unavailable": "video original no disponible",
    "No transcript available to send to AI; clips generated automatically.": "No hay transcripción disponible para enviar a la IA; clips generados automáticamente.",
    "no transcript available to send to AI": "no hay transcripción disponible para enviar a la IA",
    "AI responded but returned no valid clips within the requested criteria": "la IA respondió pero no devolvió clips válidos para los criterios",
    "account or provider was removed": "cuenta o proveedor eliminado",
    "rendered file no longer exists": "el archivo renderizado ya no existe",
    "provide at least one valid clip": "envía al menos un clip válido",
    "end must be greater than start": "el fin debe ser mayor que el inicio",
    "crop_x must be between 0.0 and 1.0": "crop_x debe estar entre 0.0 y 1.0",
    "enter the provider API key": "ingresa la clave de API del proveedor",
    "enter the OpenAI-compatible base URL": "ingresa la URL base compatible con OpenAI",
    "No AI API key configured": "No hay ninguna clave de API de IA configurada",
    "empty transcript in the selected range for AI analysis": "transcripción vacía en el rango seleccionado para análisis de IA",
    "enter the Postso API key": "ingresa la clave de API de Postso",
    "Invalid Postso API key or missing permission": "Clave de API de Postso inválida o sin permisos",
    "No connected networks found in this Postso workspace": "No se encontraron redes conectadas en este espacio de Postso",
    "no Postso channel selected to publish": "ningún canal de Postso seleccionado para publicar",
    "enter the webhook URL": "ingresa la URL del webhook",
    "faster-whisper is not installed on the server": "faster-whisper no está instalado en el servidor",
    "video has no usable audio track": "el video no tiene pista de audio utilizable",
    "analysis failed": "el análisis falló",
    "Could not download video: unknown error.": "No se pudo descargar el video: error desconocido.",
    "Private video — cannot download without authorized access.": "Video privado — no se puede descargar sin acceso autorizado.",
    "Members-only video — configure cookies.txt from an account with access.": "Video solo para miembros — configura un cookies.txt de una cuenta con acceso.",
    "Age-restricted video — configure cookies.txt in Settings > YouTube Cookies.": "Video con restricción de edad — configura cookies.txt en Configuración > Cookies de YouTube.",
    "YouTube required sign-in/anti-bot verification — configure or update your cookies.txt in Settings.": "YouTube requirió verificación de inicio de sesión/anti-bot — configura o actualiza cookies.txt en Configuración.",
    "Video is blocked in the server region.": "El video está bloqueado en la región del servidor.",
    "Video not found (HTTP 404). Check that the URL is valid.": "Video no encontrado (HTTP 404). Verifica que la URL sea válida.",
    "Video is unavailable or was removed on the source platform.": "El video no está disponible o fue eliminado en la plataforma de origen.",
    "Access denied while downloading video (HTTP 403) — try updating your cookies.txt.": "Acceso denegado al descargar el video (HTTP 403) — intenta actualizar tu cookies.txt.",
    "Rate limit exceeded on source platform (HTTP 429); try again shortly.": "Límite de solicitudes superado en la plataforma (HTTP 429); intenta nuevamente en breve.",
    "Unsupported URL for direct download.": "URL no compatible para descarga directa.",
    "Video exceeds the maximum download file size allowed on the server.": "El video supera el tamaño máximo de descarga permitido en el servidor.",
    "The download exceeded the server time limit.": "La descarga superó el límite de tiempo del servidor.",
    "The server ran out of space while downloading the video.": "El servidor se quedó sin espacio durante la descarga del video.",
    "The source denied access to the video (HTTP 403).": "La plataforma de origen denegó el acceso al video (HTTP 403).",
    "opening hook question": "pregunta de gancho inicial",
    "number in hook": "número en el gancho",
    "strong hook word": "palabra fuerte en el gancho",
    "matches topic": "coincide con el tema",
    "ends on complete sentence": "termina en una oración completa",
    "cohesive complete passage": "fragmento coherente y completo",
    "selected via Gemini AI": "seleccionado mediante Gemini AI",
    "automatic time split without transcript (edit times or generate via AI/MCP)": "división automática sin transcripción (edita los tiempos o genera vía IA/MCP)",
    "Modo manutenção ativo": "Modo mantenimiento activo",
    "Pronto para atualizar": "Listo para actualizar",
    "Operação normal": "Operación normal",
    "Novos envios pausados": "Nuevos envíos en pausa",
    "Pode reiniciar o servidor com segurança": "Puedes reiniciar el servidor con seguridad",
    "Gerenciar": "Gestionar",
    "Desativar": "Desactivar",
    "Atualização e manutenção do servidor": "Actualización y mantenimiento del servidor",
    "Bloqueia novos envios e renders enquanto as tarefas em andamento finalizam. Ao reiniciar o servidor, etapas já concluídas (download, transcrição e renders na fila) são retomadas automaticamente.": "Bloquea nuevos envíos y renders mientras finalizan las tareas activas. Al reiniciar el servidor, las etapas ya completadas (descarga, transcripción y renders en cola) se reanudan automáticamente.",
    "Ativar modo manutenção": "Activar modo mantenimiento",
    "Desativar modo manutenção": "Desactivar modo mantenimiento",
    "Bloqueado por CUTSO_MAINTENANCE=1": "Bloqueado por CUTSO_MAINTENANCE=1",
    "Modo manutenção ativado": "Modo mantenimiento activado",
    "Modo manutenção desativado": "Modo mantenimiento desactivado",
    "Server is in maintenance mode for an upcoming update; active tasks are finishing.": "El servidor está en modo mantenimiento para una actualización; las tareas activas están finalizando.",
    "Server is shutting down for an update; please retry shortly.": "El servidor se está reiniciando para actualizarse; inténtalo nuevamente en breve.",
    "enabled must be a boolean": "enabled debe ser booleano",
    "paused for server update; will resume on startup": "en pausa por actualización del servidor; se reanudará al iniciar",
    "queued for automatic resume": "en cola para reanudación automática",
    "resuming download after server restart": "reanudando descarga tras reinicio del servidor",
    "resuming transcription after server restart": "reanudando transcripción tras reinicio del servidor",
    "resuming clip selection after server restart": "reanudando selección de clips tras reinicio del servidor",
    "publish interrupted by server restart — verify before retrying": "publicación interrumpida por reinicio del servidor — verifica antes de reintentar",
    "uploaded video file is no longer on disk after server restart": "el archivo subido ya no está en disco tras el reinicio del servidor",
    "source video missing after server restart": "video original ausente tras el reinicio del servidor",
    "video file missing on disk after server restart": "archivo de video ausente en disco tras el reinicio del servidor",
    "Administração": "Administración",
    "Acesso restrito": "Acceso restringido",
    "Esta área é exclusiva para administradores do site.": "Esta área es exclusiva para administradores del sitio.",
    "Automática": "Automática",
    "Indisponível": "No disponible",
    "IA ativa": "IA activa",
    "IA padrão do servidor": "IA predeterminada del servidor",
    "Usar minha chave": "Usar mi clave",
    "Cadastros fechados por CUTSO_ALLOW_REGISTRATION=0": "Registros cerrados por CUTSO_ALLOW_REGISTRATION=0",
    "Cadastros abertos": "Registros abiertos",
    "novos usuários entram com perfil padrão": "los nuevos usuarios entran con perfil estándar",
    "Cadastros fechados": "Registros cerrados",
    "apenas usuários já criados podem entrar": "solo los usuarios existentes pueden iniciar sesión",
    "Bloqueado por ambiente": "Bloqueado por entorno",
    "Fechar cadastros": "Cerrar registros",
    "Abrir cadastros": "Abrir registros",
    "Admin": "Admin",
    "Usuário": "Usuario",
    "(você)": "(tú)",
    "Tornar usuário": "Hacer usuario",
    "Tornar admin": "Hacer admin",
    "Confirmar remoção": "Confirmar eliminación",
    "Perfil atualizado": "Rol actualizado",
    "Chave Gemini (.env):": "Clave Gemini (.env):",
    "Cookies (.env):": "Cookies (.env):",
    "Configurada": "Configurada",
    "Não definida": "No definida",
    "Não definido": "No definido",
    "admin access required": "Se requiere acceso de administrador",
    "Cookies do YouTube não configurados": "Cookies de YouTube no configuradas",
    "Sem": "Sin",
    ", o download ou a leitura automática da duração podem ser bloqueados pelo YouTube neste servidor.": ", la descarga o lectura automática de duración puede ser bloqueada por YouTube en este servidor.",
    "Configurar cookies": "Configurar cookies",
    "Duração automática indisponível neste link": "Duración automática no disponible en este enlace",
    "— ajuste a duração total em segundos abaixo antes de gerar os clipes.": "— ajusta la duración total en segundos abajo antes de generar los clips.",
    "Duração automática indisponível; ajuste a duração total (s)": "Duración automática no disponible; ajusta la duración total (s)",
    "ou": "o",
    "configure cookies.txt": "configura cookies.txt",
    "Acesso ao YouTube": "Acceso a YouTube",
    "Acesso ao YouTube não configurado": "Acceso a YouTube no configurado",
    "Sem PO Token ativo no servidor nem": "Sin un PO Token activo en el servidor ni",
    ", o download ou a leitura automática da duração podem ser bloqueados pelo YouTube.": ", la descarga o lectura automática de duración puede ser bloqueada por YouTube.",
    "Configurar acesso": "Configurar acceso",
    "— cole abaixo ou envie cookies.txt (fallback se o servidor não tiver PO Token)": "— pega abajo o sube cookies.txt (respaldo si el servidor no tiene PO Token)",
    "PO Token automático do servidor": "PO Token automático del servidor",
    "(cookies pessoais opcionais como fallback)": "(cookies personales opcionales como respaldo)",
    "PO Token automático + fallback pessoal": "PO Token automático + respaldo personal",
    "Cookies padrão do servidor": "Cookies predeterminadas del servidor",
    "Cookies do servidor": "Cookies del servidor",
    "Usar meus cookies (fallback)": "Usar mis cookies (respaldo)",
    "O servidor já gera PO Tokens automaticamente. Só adicione seus cookies se precisar baixar vídeos restritos para sua conta.": "El servidor ya genera PO Tokens automáticamente. Solo agrega tus cookies si necesitas descargar videos restringidos para tu cuenta.",
    "PO Token (bgutil):": "PO Token (bgutil):",
    "POT provider URL is not configured": "La URL del proveedor POT no está configurada",
    "POT provider unreachable": "Proveedor POT inaccesible",
    "Cookies globais do YouTube": "Cookies globales de YouTube",
    "— defina um cookies.txt geral para todos os usuários": "— define un cookies.txt general para todos los usuarios",
    "Substituir no painel": "Reemplazar en el panel",
    "Usado automaticamente por todos os usuários como padrão do servidor (cookies pessoais continuam tendo prioridade se o usuário configurar).": "Se usa automáticamente para todos los usuarios como predeterminado del servidor (las cookies personales siguen teniendo prioridad si un usuario las configura).",
    "Salvar cookies globais": "Guardar cookies globales",
    "Cookies globais atualizados no servidor": "Cookies globales actualizadas en el servidor",
    "Cookies globais removidos": "Cookies globales eliminadas",
    "transcrevendo o áudio": "transcribiendo el audio",
    "automática": "automática",
    "Análise": "Análisis",
    "Mídia": "Video",
    "Clipes": "Clips",
    "Analysis started": "Análisis iniciado",
    "Video media ready": "Video listo",
    "Obtaining video media...": "Obteniendo el video...",
    "Failed to obtain video media": "Error al obtener el video",
    "Processing audio and captions...": "Procesando audio y subtítulos...",
    "Transcription skipped": "Transcripción omitida",
    "Transcript ready": "Transcripción lista",
    "Continuing without transcript": "Continuando sin transcripción",
    "Selecting best clips...": "Seleccionando mejores clips...",
    "Clip selection completed": "Selección de clips completada",
    "Ready": "Listo",
    "Draft saved": "Borrador guardado",
    "Processing failed": "Error en el procesamiento",
    "transcribing audio": "transcribiendo el audio",
    "fetching captions": "buscando subtítulos",
    "captions loaded": "subtítulos cargados",
    "resuming download": "reanudando descarga",
    "resuming transcription": "reanudando transcripción",
    "resuming clip selection": "reanudando selección de clips",
    "queued": "en cola",
    "Could not download video.": "No se pudo descargar el video.",
    "Audio transcription failed.": "Falló la transcripción del audio.",
    "Video processing failed.": "Error al procesar el video.",
    "Audio extraction failed.": "Error al extraer el audio.",
    "Processing failed on server.": "Error de procesamiento en el servidor.",
    "Captions loaded automatically.": "Subtítulos cargados automáticamente.",
    "Original video is unavailable on the server; import it again.": "El video original no está disponible en el servidor; impórtalo de nuevo.",
    "Automatic processing warning.": "Aviso de procesamiento automático.",
    "Paste the direct link to a video, livestream, or media file.": "Pega el enlace directo de un video, directo o archivo de medios.",
    "Paste the direct link to a video or livestream, not a channel or playlist.": "Pega el enlace directo de un video o directo, no de un canal o playlist.",
    "Could not load video from this URL.": "No se pudo cargar el video desde este enlace.",
    "This channel or livestream is currently offline.": "Este canal o directo está desconectado en este momento.",
    "Unsupported URL or no video found at this link.": "Enlace no compatible o no se encontró ningún video aquí.",
    "Unsupported URL or video downloader is unavailable on this server.": "Enlace no compatible o descargador de videos no disponible en este servidor.",
    "Video is unavailable or unsupported.": "Video no disponible o no compatible.",
    "Video not found or unavailable.": "Video no encontrado o no disponible.",
    "Video unavailable or invalid YouTube link.": "Video no disponible o enlace de YouTube inválido.",
    "Invalid thumbnail link": "Enlace de miniatura inválido",
    "Could not load thumbnail": "No se pudo cargar la miniatura",
    "processing": "procesando",
    "Na fila de download": "En cola de descarga",
    "Na fila de transcrição": "En cola de transcripción",
    "Na fila de renderização": "En cola de renderizado",
    "Aguardando vaga disponível na fila...": "Esperando un lugar disponible en la cola...",
    "Aguardando vaga na fila de renderização...": "Esperando un lugar en la cola de renderizado...",
    "Renderizar todos automaticamente (apenas com IA)": "Renderizar todos automáticamente (solo con IA)",
    "Requer IA configurada (não executa em heurística ou rascunho).": "Requiere IA configurada (no se ejecuta en modo heurístico ni borrador).",
    "Configure uma IA nas Configurações ou no servidor para ativar": "Configura una IA en Configuración o en el servidor para activar",
    "Prévias (Grid)": "Vistas previas (Grid)",
    "Editor completo": "Editor completo",
    "Expandir / Editar": "Expandir / Editar",
    "Recolher prévia": "Contraer vista",
    "Renderizar": "Renderizar",
    "Modo de exibição dos cortes": "Modo de visualización de clips",
    "Processamento simultâneo (filas)": "Procesamiento simultáneo (colas)",
    "Defina quantos downloads, transcrições (Whisper) e renderizações rodam ao mesmo tempo no servidor (1 a 16).": "Define cuántas descargas, transcripciones (Whisper) y renderizados se ejecutan a la vez en el servidor (1 a 16).",
    "Salvar limites": "Guardar límites",
    "Downloads simultâneos": "Descargas simultáneas",
    "Transcrições simultâneas (Whisper)": "Transcripciones simultáneas (Whisper)",
    "Renderizações simultâneas": "Renderizados simultáneos",
    "Limites de processamento atualizados": "Límites de procesamiento actualizados",
    "Ativo via .env": "Activo vía .env",
    "Ativo no painel": "Activo en el panel",
    "— defina provedor, modelo e chave padrão para todos os usuários": "— define proveedor, modelo y clave predeterminados para todos los usuarios",
    "Usada automaticamente por todos os usuários que não configurarem uma chave pessoal. Usuários comuns veem apenas \"IA padrão do servidor\", sem acesso ao modelo ou chave.": "Se usa automáticamente para todos los usuarios que no configuren una clave personal. Los usuarios estándar solo ven \"IA predeterminada del servidor\", sin acceso al modelo ni a la clave.",
    "Provedor padrão": "Proveedor predeterminado",
    "Modelo padrão": "Modelo predeterminado",
    "Chave de API padrão": "Clave de API predeterminada",
    "Deixe em branco para manter a chave salva no painel": "Déjalo vacío para mantener la clave guardada en el panel",
    "Cole a API key padrão do servidor...": "Pega la clave de API predeterminada del servidor...",
    "Salvar IA padrão": "Guardar IA predeterminada",
    "IA padrão do servidor salva": "IA predeterminada del servidor guardada",
    "IA padrão removida do painel": "IA predeterminada eliminada del panel",
    "Waiting in download queue...": "Esperando en la cola de descarga...",
    "Waiting in transcription queue...": "Esperando en la cola de transcripción...",
    "Auto-render queued after AI selection": "Renderizado automático agregado a la cola tras selección con IA",
    "Auto-render skipped because clip selection fell back to automatic heuristic": "Renderizado automático omitido porque la selección usó modo automático sin IA",
    "download_concurrency must be an integer between 1 and 16": "Descargas simultáneas debe ser un entero entre 1 y 16",
    "transcribe_concurrency must be an integer between 1 and 16": "Transcripciones simultáneas debe ser un entero entre 1 y 16",
    "render_concurrency must be an integer between 1 and 16": "Renderizados simultáneos debe ser un entero entre 1 y 16",
    "Ativos:": "Activos:",
    "Na fila:": "En cola:",
    "Renderizando...": "Renderizando...",
    "Re-renderizar": "Volver a renderizar",
    "Não renderizado": "Sin renderizar",
    "Editar": "Editar",
    "Editar corte": "Editar clip",
    "1. Trecho": "1. Tramo",
    "2. Visual": "2. Visual",
    "3. Publicação": "3. Publicación",
    "Escolha onde o corte começa e termina.": "Elige dónde empieza y termina el clip.",
    "Início (segundos)": "Inicio (segundos)",
    "Fim (segundos)": "Fin (segundos)",
    "no vídeo:": "en el video:",
    "Duração do corte": "Duración del clip",
    "segundos": "segundos",
    "o fim precisa ser depois do início": "el fin debe ir después del inicio",
    "Por que este trecho:": "Por qué este fragmento:",
    "Enquadramento": "Encuadre",
    "Enquadramento manual": "Encuadre manual",
    "No enquadramento inteligente, o recorte acompanha o rosto automaticamente.": "En encuadre inteligente, el recorte sigue al rostro automáticamente.",
    "No modo fundo desfocado, o vídeo inteiro aparece centralizado sem recorte lateral.": "En modo fondo desenfocado, el video completo aparece centrado sin recorte lateral.",
    "Legenda": "Subtítulos",
    "Amarela": "Amarillo",
    "Branca": "Blanco",
    "Lavanda": "Lavanda",
    "Pequena": "Pequeño",
    "Média": "Mediano",
    "Grande": "Grande",
    "Extra Grande": "Extra Grande",
    "Caixa alta": "Mayúsculas",
    "Topo": "Arriba",
    "Centro": "Centro",
    "Embaixo": "Abajo",
    "Vídeo todo": "Todo el video",
    "Só no começo": "Solo al inicio",
    "Sem fundo": "Sin fondo",
    "Faixa escura": "Franja oscura",
    "Cor da legenda": "Color del subtítulo",
    "Créditos": "Créditos",
    "Textos usados no título sobre o vídeo e na publicação.": "Textos usados en el título del video y al publicar.",
    "Mudanças no visual ou no tempo pedem nova renderização": "Los cambios de estilo o tiempo requieren un nuevo renderizado",
    "Renderizado": "Renderizado",
    "Prévia visual": "Vista previa",
    "Reproduzir prévia": "Reproducir vista previa",
    "Exemplo de legenda aqui": "Ejemplo de subtítulo aquí",
    "Título do corte": "Título del clip",
    "Título aparece só nos primeiros 4s": "El título aparece solo en los primeros 4s",
    "Autor do vídeo": "Autor del video",
    "Reproduzir": "Reproducir",
    "Pausar": "Pausar",
    "Voltar 5 segundos": "Retroceder 5 segundos",
    "Avançar 5 segundos": "Adelantar 5 segundos",
    "Silenciar": "Silenciar",
    "Ativar som": "Activar sonido",
    "Tela cheia": "Pantalla completa",
    "Sair da tela cheia": "Salir de pantalla completa",
    "Renderize o corte 9:16 para liberar o agendamento e o download.": "Renderiza el clip 9:16 para habilitar la programación y la descarga.",
    "Progresso do vídeo": "Progreso del video",
    "Ver aviso": "Ver aviso"
  };

  var SIDE_ES = { esquerda: "izquierda", direita: "derecha", centro: "centro" };

  var ES_PATTERNS = [
    [/^(\d+) cortes$/, function (m) { return m[1] + (m[1] === "1" ? " clip" : " clips"); }],
    [/^Início \((.+)\)$/, function (m) { return "Inicio (" + m[1] + ")"; }],
    [/^Fim \((.+)\)$/, function (m) { return "Fin (" + m[1] + ")"; }],
    [/^até (\d+) clipes \(≈ (\d+)\)$/, function (m) { return "hasta " + m[1] + " clips (≈ " + m[2] + ")"; }],
    [/^Máx\. (\d+) clipes$/, function (m) { return "Máx. " + m[1] + " clips"; }],
    [/^Contas conectadas \((\d+)\)$/, function (m) { return "Cuentas conectadas (" + m[1] + ")"; }],
    [/^(\d+) contas conectadas$/, function (m) { return m[1] + " cuentas conectadas"; }],
    [/^Fila \((\d+)\)$/, function (m) { return "Cola (" + m[1] + ")"; }],
    [/^Cortes renderizados prontos para agendar \((\d+)\)$/, function (m) { return "Clips renderizados listos para programar (" + m[1] + ")"; }],
    [/^Rascunhos MCP \((\d+)\)$/, function (m) { return "Borradores MCP (" + m[1] + ")"; }],
    [/^Último uso: (.+)$/, function (m) { return "Último uso: " + m[1]; }],
    [/^Cortes sugeridos \((\d+)\)$/, function (m) { return "Clips sugeridos (" + m[1] + ")"; }],
    [/^Vídeos renderizados \((\d+)\)$/, function (m) { return "Videos renderizados (" + m[1] + ")"; }],
    [/^Tokens ativos \((\d+)\)$/, function (m) { return "Tokens activos (" + m[1] + ")"; }],
    [/^Clientes conectados \((\d+)\)$/, function (m) { return "Clientes conectados (" + m[1] + ")"; }],
    [/^(\d+) renderizações iniciadas$/, function (m) { return m[1] + " renderizaciones iniciadas"; }],
    [/^(\d+)% \((esquerda|direita|centro)\)$/, function (m) { return m[1] + "% (" + SIDE_ES[m[2]] + ")"; }],
    [/^Transcrição \((\d+) trechos · fonte: (.+?)(?: · idioma: (.+))?\)$/, function (m) {
      var src = m[2] === "nenhuma" ? "ninguna" : m[2];
      return "Transcripción (" + m[1] + " fragmentos · fuente: " + src + (m[3] ? " · idioma: " + m[3] : "") + ")";
    }],
    [/^Ver logs \((\d+)\)$/, function (m) { return "Ver logs (" + m[1] + ")"; }],
    [/^Ocultar logs \((\d+)\)$/, function (m) { return "Ocultar logs (" + m[1] + ")"; }],
    [/^(\d+) trechos \((.+)\)$/, function (m) { return m[1] + " fragmentos (" + m[2] + ")"; }],
    [/^(\d+) cortes \((.+)\)$/, function (m) {
      var eng = m[2] === "Automático" ? "Automático" : m[2] === "IA via MCP" ? "IA vía MCP" : m[2];
      return m[1] + (m[1] === "1" ? " clip" : " clips") + " (" + eng + ")";
    }],
    [/^Token criado \((.+)\) — copie agora, não será exibido novamente:$/, function (m) {
      return "Token creado (" + m[1] + ") — cópialo ahora, no se volverá a mostrar:";
    }],
    [/^Cadastros e usuários \((\d+)\)$/, function (m) {
      return "Registros y usuarios (" + m[1] + ")";
    }],
    [/^Usuário (.+) removido$/, function (m) {
      return "Usuario " + m[1] + " eliminado";
    }],
    [/^cookies \((.*?)\)$/, function (m) { return "cookies (" + m[1] + ")"; }],
    [/^erro (\d+)$/, function (m) { return "error " + m[1]; }],
    [/^Whisper local \((.+)\)$/, function (m) { return "Whisper local (" + m[1] + ")"; }],
    [/^Versões anteriores \((\d+)\)$/, function (m) { return "Versiones anteriores (" + m[1] + ")"; }],
    [/^IA falhou: (.+?) \(usando modo automático\)$/, function (m) {
      return "La IA falló: " + sub(m[1]) + " (usando modo automático)";
    }],
    [/^(\d+) canais$/, function (m) { return m[1] + (m[1] === "1" ? " canal" : " canales"); }],
    [/^(\d+) canais sincronizados$/, function (m) { return m[1] + (m[1] === "1" ? " canal sincronizado" : " canales sincronizados"); }],
    [/^(\d+) via Postso$/, function (m) { return m[1] + " vía Postso"; }],
    [/^Postso conectado \((\d+) canais\)$/, function (m) {
      return "Postso conectado (" + m[1] + (m[1] === "1" ? " canal)" : " canales)");
    }],
    [/^Postso sincronizado \((\d+) canais\)$/, function (m) {
      return "Postso sincronizado (" + m[1] + (m[1] === "1" ? " canal)" : " canales)");
    }],
    [/^Canais do Postso \((\d+)\)$/, function (m) { return "Canales de Postso (" + m[1] + ")"; }],
    [/^API OK \((.+) · (\d+) ms\)$/, function (m) { return "API OK (" + m[1] + " · " + m[2] + " ms)"; }],
    [/^selecting clips with (.+)$/, function (m) { return "seleccionando clips con " + m[1]; }],
    [/^good pace \(([\d.]+) words\/s\)$/, function (m) { return "buen ritmo (" + m[1] + " palabras/s)"; }],
    [/^generated via (.+)$/, function (m) { return "generado vía " + m[1]; }],
    [/^selected via (.+)$/, function (m) { return "seleccionado vía " + m[1]; }],
    [/^focus: (.+)$/, function (m) { return "enfoque: " + m[1]; }],
    [/^ffmpeg failed: (.+)$/, function (m) { return "ffmpeg falló: " + m[1]; }],
    [/^failed to extract audio: (.+)$/, function (m) { return "error al extraer el audio: " + m[1]; }],
    [/^transcription timed out after (\d+)s$/, function (m) { return "la transcripción superó el límite de " + m[1] + "s"; }],
    [/^local transcription failed: (.+?)( — using YouTube captions)?$/, function (m) {
      return "falló la transcripción local: " + sub(m[1]) + (m[2] ? " — usando subtítulos de YouTube" : "");
    }],
    [/^(.+?) returned no valid clips; generated clips using automatic mode\.$/, function (m) {
      return m[1] + " no devolvió clips válidos; clips generados en modo automático.";
    }],
    [/^(.+?) failed \((.+)\); generated clips using automatic mode\.$/, function (m) {
      return m[1] + " falló (" + sub(m[2]) + "); clips generados en modo automático.";
    }],
    [/^Could not download video: (.+)$/, function (m) { return "No se pudo descargar el video: " + sub(m[1]); }],
    [/^missing: (.+)$/, function (m) { return "falta: " + m[1]; }],
    [/^timestamps must stay within video duration(?: \((.+)\))?$/, function (m) {
      return "los tiempos deben estar dentro de la duración del video" + (m[1] ? " (" + m[1] + ")" : "");
    }],
    [/^times must stay within video duration \((.+)\)$/, function (m) {
      return "los tiempos deben estar dentro de la duración del video (" + m[1] + ")";
    }],
    [/^video is still being processed \(status: (.+?)\)(?:; wait for it to finish)?$/, function (m) {
      return "el video aún se está procesando (estado: " + m[1] + ")";
    }],
    [/^(\d+) (tarefa ativa|tarefas ativas)$/, function (m) { return m[1] + (m[1] === "1" ? " tarea activa" : " tareas activas"); }],
    [/^(\d+) (vídeo|vídeos)$/, function (m) { return m[1] + (m[1] === "1" ? " video" : " videos"); }],
    [/^(\d+) (render|renders)$/, function (m) { return m[1] + (m[1] === "1" ? " render" : " renders"); }],
    [/^(\d+) (vídeo|vídeos) · (\d+) (render|renders)$/, function (m) {
      return m[1] + (m[1] === "1" ? " video" : " videos") + " · " + m[3] + (m[3] === "1" ? " render" : " renders");
    }],
    [/^\((\d+) (vídeo|vídeos) · (\d+) (render|renders)\)$/, function (m) {
      return "(" + m[1] + (m[1] === "1" ? " video" : " videos") + " · " + m[3] + (m[3] === "1" ? " render" : " renders") + ")";
    }],
    [/^Ativo \((\d+) ms\)$/, function (m) { return "Activo (" + m[1] + " ms)"; }],
    [/^Indisponível \((.+)\)$/, function (m) { return "No disponible (" + m[1] + ")"; }],
    [/^PO Token OK \((\d+) ms\)$/, function (m) { return "PO Token OK (" + m[1] + " ms)"; }],
    [/^downloading video \((\d+)%\)$/, function (m) { return "descargando el video (" + m[1] + "%)"; }],
    [/^transcribing audio \((\d+)%\)$/, function (m) { return "transcribiendo el audio (" + m[1] + "%)"; }],
    [/^Na fila de (download|transcrição|renderização) \((\d+) de (\d+)\)$/, function (m) {
      var st = m[1] === "transcrição" ? "transcripción" : m[1] === "renderização" ? "renderizado" : "descarga";
      return "En cola de " + st + " (" + m[2] + " de " + m[3] + ")";
    }],
    [/^Na fila de (download|transcrição|renderização) \(posição (\d+)\)$/, function (m) {
      var st = m[1] === "transcrição" ? "transcripción" : m[1] === "renderização" ? "renderizado" : "descarga";
      return "En cola de " + st + " (posición " + m[2] + ")";
    }],
    [/^Ativos: (\d+) · Na fila: (\d+)$/, function (m) {
      return "Activos: " + m[1] + " · En cola: " + m[2];
    }],
    [/^queued for (download|transcription|render) \(position (\d+) of (\d+)\)$/, function (m) {
      var st = m[1] === "transcription" ? "transcripción" : m[1] === "render" ? "renderizado" : "descarga";
      return "en cola de " + st + " (posición " + m[2] + " de " + m[3] + ")";
    }],
    [/^queued for (download|transcription|render)$/, function (m) {
      var st = m[1] === "transcription" ? "transcripción" : m[1] === "render" ? "renderizado" : "descarga";
      return "en cola de " + st;
    }],
    [/^Processando \((\d+)%\)$/, function (m) {
      return "Procesando (" + m[1] + "%)";
    }]
  ];

  var DICTS = { en: EN, pt: PT, es: ES };
  var PATS = { en: EN_PATTERNS, pt: PT_PATTERNS, es: ES_PATTERNS };

  var norm = function (s) { return String(s).replace(/\s+/g, " ").trim(); };
  var has = Object.prototype.hasOwnProperty;

  function sub(text) {
    var t = lookup(text);
    return t === null ? text : t;
  }

  function matchSingle(core) {
    var dict = DICTS[lang] || EN;
    if (has.call(dict, core)) return dict[core];
    var pats = PATS[lang] || EN_PATTERNS;
    for (var i = 0; i < pats.length; i++) {
      var m = core.match(pats[i][0]);
      if (m) return pats[i][1](m);
    }
    return null;
  }

  function lookup(core) {
    var direct = matchSingle(core);
    if (direct !== null) return direct;

    var seps = ["; ", " · "];
    for (var s = 0; s < seps.length; s++) {
      var sep = seps[s];
      if (core.indexOf(sep) > 0) {
        var parts = core.split(sep);
        var hit = false;
        var out = parts.map(function (p) {
          var t = matchSingle(p);
          if (t === null) return p;
          hit = true;
          return t;
        });
        if (hit) return out.join(sep);
      }
    }
    return null;
  }

  function tr(str) {
    if (typeof str !== "string") return str;
    var core = norm(str);
    if (!core) return str;
    var hit = lookup(core);
    if (hit === null) return str;
    var trimmed = str.trim();
    var start = str.indexOf(trimmed);
    var lead = str.slice(0, Math.max(0, start));
    var trail = str.slice(Math.max(0, start) + trimmed.length);
    return lead + hit + trail;
  }

  var TEXT_SKIP = "script,style,textarea,pre,code,[data-no-i18n],.log-row,.project-title,.user-email";
  var ATTR_SKIP = "[data-no-i18n],.log-row,.project-title,.user-email";
  var ATTRS = ["placeholder", "title", "aria-label"];

  var textRec = new WeakMap();
  var attrRec = new WeakMap();

  function applyText(node) {
    var el = node.parentElement;
    if (!el || el.closest(TEXT_SKIP)) return;
    var cur = node.nodeValue;
    var rec = textRec.get(node);
    if (!rec || rec.out !== cur) {
      rec = { src: cur, out: cur };
      textRec.set(node, rec);
    }
    var out = tr(rec.src);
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
      rec = { src: cur, out: cur };
      recs[name] = rec;
    }
    var out = tr(rec.src);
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

  var META_DESC = {
    en: "Turn long videos into vertical (9:16) clips with captions and publish or schedule them on social networks.",
    pt: "Transforma vídeos longos em cortes verticais (9:16) com legendas e publica ou agenda em redes sociais.",
    es: "Convierte videos largos en clips verticales (9:16) con subtítulos y publícalos o prográmalos en redes sociales."
  };

  function applyMeta() {
    var meta = getLangMeta(lang);
    document.documentElement.lang = meta.htmlLang;
    var desc = META_DESC[lang] || META_DESC.en;
    ["meta[name='description']", "meta[property='og:description']"].forEach(function (sel) {
      var el = document.querySelector(sel);
      if (el) el.setAttribute("content", desc);
    });
  }

  // ---- Language Dropdown Menu ----
  var GLOBE_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
    '<circle cx="12" cy="12" r="10"/><path d="M2 12h20"/>' +
    '<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>' +
    "</svg>";

  function closeAllMenus(except) {
    document.querySelectorAll(".lang-menu").forEach(function (menu) {
      if (menu === except) return;
      var pop = menu.querySelector(".lang-pop");
      var btn = menu.querySelector(".lang-btn");
      if (pop) pop.hidden = true;
      if (btn) btn.setAttribute("aria-expanded", "false");
    });
  }

  function makeMenu() {
    var meta = getLangMeta(lang);
    var wrap = document.createElement("div");
    wrap.className = "lang-menu";
    wrap.setAttribute("data-no-i18n", "");

    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lang-btn";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", "Language");
    btn.title = meta.name;
    btn.innerHTML = GLOBE_SVG + '<span class="lang-btn-code">' + meta.short + '</span><span class="lang-chev" aria-hidden="true">▾</span>';

    var pop = document.createElement("div");
    pop.className = "lang-pop";
    pop.setAttribute("role", "listbox");
    pop.hidden = true;

    LIST.forEach(function (item) {
      var opt = document.createElement("button");
      opt.type = "button";
      opt.className = "lang-opt" + (item.code === lang ? " active" : "");
      opt.dataset.lang = item.code;
      opt.setAttribute("role", "option");
      opt.setAttribute("aria-selected", String(item.code === lang));
      opt.innerHTML = '<span>' + item.name + '</span><span class="lang-opt-code">' + item.short + '</span>';
      opt.addEventListener("click", function (e) {
        e.stopPropagation();
        pop.hidden = true;
        btn.setAttribute("aria-expanded", "false");
        setLang(item.code);
      });
      pop.appendChild(opt);
    });

    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var willOpen = pop.hidden;
      closeAllMenus(wrap);
      pop.hidden = !willOpen;
      btn.setAttribute("aria-expanded", String(willOpen));
    });

    wrap.appendChild(btn);
    wrap.appendChild(pop);
    return wrap;
  }

  function ensureMenus() {
    document.querySelectorAll(".topbar-actions,.auth-card").forEach(function (host) {
      if (!host.querySelector(":scope > .lang-menu")) host.appendChild(makeMenu());
    });
  }

  function refreshMenus() {
    var meta = getLangMeta(lang);
    document.querySelectorAll(".lang-menu").forEach(function (menu) {
      var codeEl = menu.querySelector(".lang-btn-code");
      var btn = menu.querySelector(".lang-btn");
      if (codeEl) codeEl.textContent = meta.short;
      if (btn) btn.title = meta.name;
      menu.querySelectorAll(".lang-opt").forEach(function (opt) {
        var on = opt.dataset.lang === lang;
        opt.className = "lang-opt" + (on ? " active" : "");
        opt.setAttribute("aria-selected", String(on));
      });
    });
  }

  function setLang(code) {
    if (SUPPORTED.indexOf(code) < 0 || code === lang) return;
    lang = code;
    try { localStorage.setItem(KEY, code); } catch (e) { /* ignore */ }
    applyMeta();
    applyTree(document.body);
    refreshMenus();
    try {
      window.dispatchEvent(new CustomEvent("cutso:langchange", { detail: { lang: code } }));
    } catch (e) { /* ignore */ }
  }

  function start() {
    document.addEventListener("click", function () { closeAllMenus(null); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeAllMenus(null);
    });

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
      ensureMenus();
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
    ensureMenus();
  }

  var apiObj = {
    tr: tr,
    lang: function () { return lang; },
    locale: function () { return getLangMeta(lang).locale; },
    setLang: setLang,
    set: setLang,
    apply: applyTree,
    LIST: LIST.slice()
  };

  window.CutsoI18n = apiObj;

  if (typeof document !== "undefined") {
    if (document.body) start();
    else document.addEventListener("DOMContentLoaded", start);
  }
})();
