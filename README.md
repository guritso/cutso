# <img src="public/favicon.svg" alt="" width="28" height="28" align="absmiddle"> Cutso

Self-hosted tool for turning long-form videos into 9:16 vertical clips with word-level burned-in captions, smart framing, and social scheduling.

![Cutso clip editor](docs/cutso-editor.png)

## Features

- **Video input**: HTTPS URLs via `yt-dlp` (YouTube, Twitch, Kick, Vimeo, TikTok, Instagram, X, Bilibili, etc.) or direct file upload.
- **Transcription**: Local CPU transcription via [`faster-whisper`](https://github.com/SYSTRAN/faster-whisper) with word-level timestamps and an editable transcript.
- **Clip selection**: Local heuristic scoring (EN/PT) or AI selection via Gemini, OpenAI, Anthropic, OpenRouter, or any OpenAI-compatible endpoint (configured in Settings or Administration).
- **Rendering & framing**: 1080×1920 MP4 output via `ffmpeg` + `libass` (captions, title overlay, credits) with manual crop/blur or smart framing (OpenCV, [PyAutoFlip](https://github.com/AhmedHisham1/pyautoflip)).
- **Publishing**: Direct publishing and scheduling to YouTube Shorts, Instagram Reels, Facebook Reels, TikTok, Postiz, Schedule & Chill, and webhooks.
- **MCP server (`/mcp`)**: Streamable HTTP endpoint with Bearer token and OAuth 2.1 (PKCE) auth for managing drafts, transcripts, clips, renders, and posts.

## Setup

### Docker Compose

Bundles `ffmpeg`, `yt-dlp`, `faster-whisper` (`small`), framing engines, and `bgutil-ytdlp-pot-provider`. Listens on port `3000` with persistent storage in `/data`.

```bash
cp .env.example .env
docker compose up -d --build
```

### Local

Requires Node.js 26, `ffmpeg` (with `libass`), Python 3, `faster-whisper`, and `yt-dlp` (`opencv-python-headless` optional for OpenCV smart framing). Listens on port `3000`.

```bash
pip install faster-whisper yt-dlp opencv-python-headless
npm install
cp .env.example .env
npm run dev
```

## Configuration

Full list in [`.env.example`](.env.example). Main options:

| Variable | Description |
|---|---|
| `CUTSO_PUBLIC_URL` | Public HTTPS origin (Instagram publishing, MCP, OAuth) |
| `CUTSO_SECRET_KEY` | Session cookie signing secret |
| `CUTSO_ALLOW_REGISTRATION` | Allow new sign-ups (`1` = open, `0` = locked, empty = auto-close after admin setup) |
| `CUTSO_MAX_UPLOAD_SIZE` | Max direct upload size (default `2G`) |
| `CUTSO_TRUST_PROXY` | Reverse proxy trust policy (default `loopback, linklocal, uniquelocal`) |
| `CUTSO_WHISPER_MODEL` | `tiny`, `base`, `small`, `medium`, or `large-v3` |
| `CUTSO_VIDEO_HOSTS` | Extra comma-separated HTTPS hostnames for URL imports |

## License

[MIT](LICENSE)
