# Cutso — Node server + ffmpeg + yt-dlp + faster-whisper (local CPU transcription)
FROM node:26-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      python3 python3-pip python3-venv \
      fonts-dejavu-core \
      ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Isolated Python environment for faster-whisper and yt-dlp[default] + bgutil-ytdlp-pot-provider (YouTube PO tokens).
RUN python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
 && /opt/venv/bin/pip install --no-cache-dir faster-whisper "yt-dlp[default]" bgutil-ytdlp-pot-provider
ARG CUTSO_INSTALL_OPENCV=0
RUN if [ "${CUTSO_INSTALL_OPENCV}" = "1" ]; then \
      /opt/venv/bin/pip install --no-cache-dir 'opencv-python-headless>=4.8,<5'; \
    fi
ENV PATH="/opt/venv/bin:${PATH}"

# Bundle the model for offline transcription.
ARG WHISPER_MODEL=small
ENV CUTSO_WHISPER_MODEL=${WHISPER_MODEL} \
    CUTSO_WHISPER_DIR=/opt/whisper-models
RUN python3 -c "from faster_whisper import WhisperModel; WhisperModel('${WHISPER_MODEL}', device='cpu', compute_type='int8', download_root='/opt/whisper-models')"

WORKDIR /app
COPY package.json bun.lock* ./
RUN npm install --no-audit --no-fund

COPY . .
RUN npm run build

ENV NODE_ENV=production \
    CUTSO_DATA=/data \
    PORT=3000
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/config || exit 1

CMD ["node_modules/.bin/tsx", "server.ts"]
