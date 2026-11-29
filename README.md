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
- **YouTube & link support**: `yt-dlp` (with per-user `cookies.txt` uploaded in the web UI or `CUTSO_COOKIES`) plus HTTPS and oEmbed fallbacks. Failures are logged and shown to the user.
- **Built-in MCP server (`/mcp`)**: Streamable HTTP Model Context Protocol server with token management and session tracking in **Settings**. Supports a **Draft → MCP** workflow where Claude or another MCP client inspects drafts and transcripts, writes clips, renders MP4s and schedules posts.

Video imports accept HTTPS on port 443 from supported platforms. For self-hosted files or other trusted sources, add the initial link's hostname to `CUTSO_VIDEO_HOSTS` as a comma-separated list. Redirects, playlists, and media CDNs may use other HTTPS hosts. Cutso resolves and checks each destination, blocks private and reserved addresses, and connects to the checked IP. Uploading a file remains available for other sources and for live sources that require FFmpeg to fetch the stream.

The built-in Chinese video sources include Bilibili (including `b23.tv` links), AcFun, Tencent Video, Mango TV, Weibo, Douyin, and Xigua. Paste an HTTPS link to the specific video. Douyin and Xigua may require a fresh Netscape `cookies.txt` export from your browser. Upload it in **Settings → Cookies → Edit → Add**. Give the export a name and save it. Each entry can be removed independently. For each platform, Cutso uses the newest matching entry. Admins can manage named entries under **Admin → Global cookies**. For YouTube, Douyin and Xigua, the newest matching global entry is used when the user has no personal entry for that platform. Cutso only passes the matching platform's cookies to yt-dlp for each video.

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
(`CUTSO_PYTHON` defaults to `python3`). Docker builds install OpenCV by default
and verify that it imports in the bundled Python environment. Use
`--build-arg CUTSO_INSTALL_OPENCV=0` to omit it. If you override
`CUTSO_PYTHON`, verify that the selected interpreter can import `cv2`.
To use YuNet, set `CUTSO_YUNET_MODEL` to a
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

### External framing engines

In **Administration → Smart framing engine**, select the built-in OpenCV
engine (the default), [Autocrop-vertical](https://github.com/kamilstanuch/Autocrop-vertical),
or [PyAutoFlip](https://github.com/AhmedHisham1/pyautoflip). The setting applies
to new automatic renders. Both external engines process only the selected clip.
Cutso applies the captions, title and credits afterward and uses the original
audio. The external engines use their own detection parameters and produce video
directly, so they do not populate Cutso's per-segment layout.

- **Autocrop-vertical**: for a native installation, install its requirements in a dedicated Python
  environment. Set `CUTSO_AUTOCROP_SCRIPT` to the absolute path to its
  `main.py` and `CUTSO_AUTOCROP_PYTHON` to that environment's Python executable.
  Its public repository does not declare a license, and the Ultralytics model
  has [separate license terms](https://www.ultralytics.com/license).
- **PyAutoFlip**: for a native installation, install `pyautoflip` in a dedicated Python environment.
  Set `CUTSO_PYAUTOFLIP_BIN` to its CLI executable if it is outside `PATH`.
  Cutso uses saliency mode. PyAutoFlip is [MIT licensed](https://github.com/AhmedHisham1/pyautoflip/blob/main/LICENSE).
  Its dependencies and model weights may have separate terms.

The Docker image installs both CLIs and configures their executable paths.
Rebuild and recreate the service with `docker compose up -d --build` to
update an existing deployment. The image includes PyAutoFlip's InsightFace detector and verifies its SHA-256 at build time. Other weights may download on first use. An
unavailable engine falls back to standard framing with a render warning.

## Deploy with Docker / Dokploy

Build with Docker BuildKit and the Buildx CLI plugin installed on the build host.
Compose builds one deployable image. Its `cutso-base` stage contains the media
tools and the offline Whisper model. The final `cutso-app` stage installs Node
dependencies and copies the application. On the same builder, source-only edits
reuse the base and Node dependency layers. Editing static assets also skips the
TypeScript check. Keep the builder cache between deployments to reuse layers
and the pip and npm download caches.

1. Point Dokploy Compose (or a Docker app) to this repository (`Dockerfile` / `docker-compose.yml`).
2. Expose port `3000` in the domain settings.
3. Persistent storage at `/data` is already configured in `docker-compose.yml` (`cutso-data:/data`).
4. Set environment variables:
   - `CUTSO_PUBLIC_URL=https://your-domain.com`
   - `CUTSO_SECRET_KEY=<random-64-char-secret>`
   - `GEMINI_API_KEY=<optional>` (clip selection only)
   - `CUTSO_ALLOW_REGISTRATION=1` (switch to `0` after creating your account)

Cutso sends HSTS for HTTPS requests. Configure the TLS-terminating reverse proxy to forward `X-Forwarded-Proto: https`. The web UI allows same-origin framing by default. To embed it elsewhere, list the exact HTTPS origins in `CUTSO_FRAME_ANCESTORS`.

The image installs `ffmpeg`, `yt-dlp` and `faster-whisper`, and bundles the Whisper model (build arg `WHISPER_MODEL`, default `small`). The build needs internet access to download it. Plan for roughly 2 GB of RAM while transcribing. `yt-dlp` breaks when YouTube changes; rebuild the image regularly to get a fresh version.

The optional YouTube PO token provider needs access to the same loopback interface as Cutso's media proxy. Docker Compose shares Cutso's network namespace with the provider and binds both services' media endpoints to loopback.

Server logs (`docker logs`) show download, transcription, render and scheduler errors with their reason.

For an existing Compose deployment, rebuild and recreate the Cutso service
with `docker compose up -d --build`. This reuses the `cutso-data` volume.
Verify OpenCV with:

```bash
docker compose exec cutso sh -c '"${CUTSO_PYTHON:-python3}" -c "import cv2; print(cv2.__version__)"'
```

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

OAuth requires a registered client and S256 PKCE. Set `CUTSO_PUBLIC_URL` to the frontend origin. In **Administration → OAuth for MCP**, enter one exact callback URL per line and choose whether automatic registration is off, limited to approved callback URLs, or available to any app with a public HTTPS callback. Each user signs in and approves access to their own account. Changes take effect immediately and apply to new authorizations. Previously authorized users keep their existing access and any refresh grants until expiry or revocation.

Automatic registration starts off. `CUTSO_OAUTH_REDIRECT_URIS` supplies the initial callback list until it is first saved in Administration. For manual provisioning, set `CUTSO_OAUTH_REGISTRATION_TOKEN` to a random secret of at least 32 characters, call `POST /register` with that token, and configure the client with the returned ID. Keep the registration secret on the provisioning side.

OAuth access tokens expire after one hour. To enable refresh tokens, set `CUTSO_OAUTH_ALLOW_OFFLINE_ACCESS=1`, register the client with the `refresh_token` grant and `offline_access` scope, and request `offline_access` at consent.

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
