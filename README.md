# Cutso ✂️

Transforma vídeos longos em cortes verticais (9:16) com legendas, **sem marca d'água**, e publica ou agenda
em YouTube Shorts, Facebook Reels, Instagram Reels e TikTok. Feito para rodar no seu próprio servidor.

- **Sem IA paga.** Transcrição local (faster-whisper, CPU) e escolha de trechos por heurísticas (gancho,
  ritmo de fala, início/fim de frase, pausas). Nota de 0 a 10 por corte.
- **Interface web** (login, enviar link ou arquivo, editar trecho/legenda, renderizar, agendar).
- **Servidor MCP** com as mesmas operações, para o Claude ou outro cliente MCP.
- **Publicação interna** (APIs oficiais, com os *seus* apps) **ou externa** (Postso/Postiz, webhook). O interno é opcional.
- Trava de **89 s** nos renders, o limite dos Reels do Instagram/Facebook.

## Rodar

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
cp .env.example .env            # ajuste CUTSO_PUBLIC_URL e CUTSO_SECRET_KEY
export CUTSO_DATA=$PWD/data
.venv/bin/uvicorn cutso.api:app --host 127.0.0.1 --port 8000
```

Precisa de `ffmpeg` (com libass) e, para links do YouTube, `yt-dlp` e `node`. O **primeiro cadastro vira o dono**;
depois o cadastro fecha (reabra com `CUTSO_ALLOW_REGISTRATION=1`).

### MCP

```bash
.venv/bin/python -m cutso.mcp_server                  # stdio (local)
CUTSO_MCP_TOKEN=um-segredo-longo .venv/bin/python -m cutso.mcp_server --http 8765   # HTTP, exige Bearer
```

Ferramentas: `add_video`, `add_video_file`, `get_job`, `list_videos`, `list_clips`, `update_clip`, `reanalyze`,
`render_clip`, `get_render`, `list_accounts`, `list_providers`, `schedule_post`, `list_posts`.
No MCP, tudo pertence ao primeiro usuário cadastrado.

## Estado atual (honesto)

| Parte | Estado |
|---|---|
| Download de arquivo, transcrição, seleção, render 9:16 + legendas | testado com um vídeo real |
| API, login, trava de 90 s, cancelamento | testado |
| Agendador + provedor **webhook** | testado de ponta a ponta com receptor local |
| MCP por HTTP com token | testado (401 sem token; chamadas de ferramenta ok) |
| Interface web | arquivos servidos e JS válido; **não aberta num navegador ainda** |
| **YouTube, Facebook, Instagram, TikTok, Postiz** | **escritos conforme a documentação, NÃO testados com contas reais** |
| Download por link do YouTube | falha no servidor atual ("confirme que não é um robô"); use `CUTSO_COOKIES` ou envie o arquivo |

Pontos a saber:
- **TikTok:** enquanto o app não passa na auditoria, os posts saem privados (`SELF_ONLY`).
- **Instagram:** baixa o vídeo de uma URL pública; precisa de `CUTSO_PUBLIC_URL` em HTTPS.
- **Credenciais** das contas ficam no SQLite em texto. Proteja o diretório de dados e use HTTPS.
- A seleção de trechos é heurística: boa para fala/entrevista, não entende o conteúdo como uma IA entenderia.
- Render em modo "fundo desfocado" leva mais de 1 min para 40 s de vídeo numa CPU de 2 núcleos.

## Licença
MIT
