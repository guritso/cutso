# Cutso

Turns long-form videos into vertical 9:16 short clips with burned-in captions, **no watermark**, and scheduling/publishing to YouTube Shorts, Instagram Reels, Facebook Reels, TikTok, or external webhooks.

The web interface is available in **Português (Brasil)** and **English** — use the language switch (PT | EN) at the top of any page. The choice is remembered in your browser.

## Features

- **Real video processing**: `ffmpeg` (with `libass` captions) crops/blurs into 1080x1920 MP4 clips capped for Reels/Shorts. Rendering requires the original video file; if the download failed, the video is marked as failed with the reason instead of producing a fake render.
- **Local transcription (no AI API)**: audio is transcribed on the server by [`faster-whisper`](https://github.com/SYSTRAN/faster-whisper) (model `small`, CPU, int8). It produces text with **per-word timestamps**, which drive the word-by-word captions. The language is detected automatically (or forced with `CUTSO_WHISPER_LANGUAGE`).
  - A VAD (silence) filter is applied first. With loud music the filter can erase every word, so when that happens the transcription is repeated without the filter.
  - The transcript always comes from the audio. YouTube captions are only a last-resort fallback when Whisper is not installed or fails (the video then shows a warning).
  - Whisper can misspell proper names and technical terms; you can edit the transcript in the video page.
- **Clip selection**: a local heuristic engine (English + Portuguese) picks hooks from the transcript. If `GEMINI_API_KEY` is set, Gemini is used **only to choose and title the clips** (never to transcribe); if Gemini fails, Cutso falls back to the heuristic engine.
- **YouTube & link support**: `yt-dlp` (with per-user `cookies.txt` uploaded in the web UI or `CUTSO_COOKIES`) plus HTTP/oEmbed fallbacks. Failures are logged and shown to the user.
- **Built-in MCP server (`/mcp`)**: Streamable HTTP Model Context Protocol server with token management and session tracking in **Settings**. Supports a **Draft → MCP** workflow where Claude or another MCP client inspects drafts and transcripts, writes clips, renders MP4s and schedules posts.

## Local development

Requirements: Node.js 26 LTS, `ffmpeg` (with `libass`), `python3` with `faster-whisper`, and `yt-dlp` for external URLs.

```bash
pip install faster-whisper yt-dlp     # preferably inside a virtualenv
npm install
cp .env.example .env
npm run dev
```

The server listens on `http://localhost:3000` (and `/mcp` on the same port). The first transcription downloads the Whisper model into `$CUTSO_DATA/models`.

Rough speed on CPU with the `small` model: a few times faster than real time on a modern multi-core machine, slower on small VPSs. Use `CUTSO_WHISPER_MODEL=base` (faster) or `medium` (more accurate) to trade speed for quality. Only one transcription runs at a time.

## Smart framing

Set `smart_framing: "auto"` on `add_video_url` to set the video default, on
`update_clip` to override it for one clip, or on `render_clip` to override it for
one render. The default is `"off"`. An explicit `mode` or `crop_x` on the render
request takes precedence. All three tools accept `face_min_height` (default
`0.1`, a fraction of the frame height) and `min_segment` (default `2` seconds).

Install `opencv-python-headless>=4.8,<5` in the Python environment used by Cutso
(`CUTSO_PYTHON` defaults to `python3`). For Docker builds use
`--build-arg CUTSO_INSTALL_OPENCV=1`. To use YuNet, set `CUTSO_YUNET_MODEL` to a
local path to the [YuNet ONNX file from OpenCV Zoo](https://github.com/opencv/opencv_zoo/blob/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx)
(mount it inside the container for Docker).
OpenCV's bundled Haar cascade is the fallback. The render job analyzes only
the clip, offline, on the CPU. If analysis is unavailable, the render uses the
manual settings and returns a warning in `get_render_status` and the render
details in `get_job_status`.

The computed `layout` uses seconds relative to the clip start and is returned
by `list_clips`, `update_clip`, and `get_video_config_and_transcript`. A render
with multiple layout segments uses a 30 fps video grid for the cuts and maps
the original audio interval as a single stream.

## Deploy with Docker / Dokploy

1. Point Dokploy Compose (or a Docker app) to this repository (`Dockerfile` / `docker-compose.yml`).
2. Expose port `3000` in the domain settings.
3. Persistent storage at `/data` is already configured in `docker-compose.yml` (`cutso-data:/data`).
4. Set environment variables:
   - `CUTSO_PUBLIC_URL=https://your-domain.com`
   - `CUTSO_SECRET_KEY=<random-64-char-secret>`
   - `GEMINI_API_KEY=<optional>` (clip selection only)
   - `CUTSO_ALLOW_REGISTRATION=1` (switch to `0` after creating your account)

The image installs `ffmpeg`, `yt-dlp` and `faster-whisper`, and bundles the Whisper model (build arg `WHISPER_MODEL`, default `small`). The build needs internet access to download it. Plan for roughly 2 GB of RAM while transcribing. `yt-dlp` breaks when YouTube changes; rebuild the image regularly to get a fresh version.

Server logs (`docker logs`) show download, transcription, render and scheduler errors with their reason.

## Storage and upgrades

Cutso uses the built-in Node SQLite driver. The database is `$CUTSO_DATA/cutso.sqlite`.
For local use, set `CUTSO_DATA` in the process environment to a persistent directory.
The default outside Docker is under the operating system's temporary directory.
The Compose service mounts a persistent volume at `/data`.

To upgrade from JSON:

1. Stop the old server and back up the entire data volume, including media, cookies and `store.json`. Keep this backup private because it contains credentials.
2. Start one instance of the new image with the same volume and signing key. Before serving requests, it imports the legacy snapshot in a single transaction. The original JSON is preserved. Subsequent starts use SQLite.
3. If import fails, inspect the reported collection, correct the source on a copy and retry. An unsupported or damaged database requires recovery from backup.
4. Verify login, administrator access, a saved project, and a clip edit after restarting. Check the job queue and interrupted publications before opening traffic.
5. To roll back, stop the new server, restore the pre-upgrade volume and start the previous image. Changes made since the backup are lost. For future backups, stop the server and copy the entire volume.

## MCP tools

Connect any Streamable HTTP MCP client to `https://your-domain.com/mcp` with `Authorization: Bearer <token>` (tokens are created in **Settings** or via `CUTSO_MCP_TOKEN`).

| Tool | Purpose |
|---|---|
| `add_video_url` | Import a link (as a draft or to generate clips right away) |
| `list_drafts`, `list_videos` | List drafts / all videos (with processing status) |
| `get_video_config_and_transcript` | Settings, transcript (with source and language) and warnings |
| `transcribe_video` | Re-run the local Whisper transcription of a downloaded video |
| `generate_clips_with_ai` | Generate clips (Gemini if configured, otherwise heuristic) |
| `save_ai_clips` | Save clips chosen by the client (replaces existing clips unless `append=true`) |
| `list_clips`, `update_clip` | Read / edit clips |
| `render_clip`, `get_render_status` | Render a 9:16 MP4 and poll its status |
| `list_accounts`, `schedule_post` | Connected accounts and publishing |

## License

MIT
