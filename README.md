# Cutso

Turns long-form videos into vertical 9:16 short clips with burned-in captions, **no watermark**, and scheduling/publishing to YouTube Shorts, Instagram Reels, Facebook Reels, TikTok, or external webhooks.

## Features

- **Real Video Processing**: Uses `ffmpeg` (with `libass` captions) to crop/blur into 1080x1920 MP4 clips capped cleanly for Reels/Shorts.
- **YouTube & Link Support**: Uses `yt-dlp` (with per-user `cookies.txt` uploaded via Web UI or `CUTSO_COOKIES`) plus HTTP/oEmbed fallbacks.
- **Gemini AI + Local Fallback**: When `GEMINI_API_KEY` is configured on the server, Cutso transcribes audio (`gemini-3.5-transcribe`) and selects viral hooks (`gemini-4-hydrogen`); otherwise it falls back to caption/audio heuristics.
- **Built-in MCP Server (`/mcp`)**: Streamable HTTP Model Context Protocol server with token management and active session tracking/disconnect from **Settings** in the web app. Supports a **Draft -> MCP** workflow where Claude or another MCP client inspects saved drafts, transcripts, and settings, writes clips (`save_ai_clips` / `generate_clips_with_ai`), renders MP4s, and schedules posts.

## Local Development

Requirements: Node.js 20+, `ffmpeg` (with `libass`), and optionally `yt-dlp` + `python3` for downloading external video URLs.

```bash
npm install
cp .env.example .env
npm run dev
```

The server listens on `http://localhost:3000` (and `/mcp` on the same port).

## Deploy with Docker / Dokploy

1. Point your Dokploy Compose or Docker app to this repository (`Dockerfile` / `docker-compose.yml`).
2. Expose port `3000` in Dokploy's domain settings.
3. Mount persistent storage at `/data` (already configured in `docker-compose.yml` via `cutso-data:/data`).
4. Set environment variables in Dokploy:
   - `CUTSO_DATA=/data`
   - `CUTSO_PUBLIC_URL=https://your-domain.com`
   - `CUTSO_SECRET_KEY=<random-64-char-secret>`
   - `GEMINI_API_KEY=<optional-gemini-key>`
   - `CUTSO_ALLOW_REGISTRATION=1` (switch to `0` after registering your account)

## MCP Tools

Connect any Streamable HTTP MCP client to `https://your-domain.com/mcp` with `Authorization: Bearer <token>` (tokens are created in **Settings** in the web app or via `CUTSO_MCP_TOKEN`).

Available tools:
- `list_drafts`, `get_video_config_and_transcript`, `save_ai_clips`, `generate_clips_with_ai`
- `add_video`, `list_videos`, `list_clips`, `update_clip`, `render_clip`, `get_render`
- `list_accounts`, `schedule_post`

## License

MIT
