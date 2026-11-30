# syntax=docker/dockerfile:1
# Cutso — Node server + ffmpeg + yt-dlp + faster-whisper (local CPU transcription)
FROM node:26-bookworm-slim AS transcription

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg \
      python3 python3-dev python3-pip python3-venv g++ libgl1 libglib2.0-0 \
      fonts-dejavu-core \
      ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

# Isolated Python environment for faster-whisper, yt-dlp with browser impersonation, and YouTube PO tokens.
RUN --mount=type=cache,target=/root/.cache/pip python3 -m venv /opt/venv \
 && /opt/venv/bin/pip install --upgrade pip \
 && /opt/venv/bin/pip install faster-whisper "yt-dlp[default,curl-cffi]" bgutil-ytdlp-pot-provider
ENV PATH="/opt/venv/bin:${PATH}"

FROM transcription AS whisper-model
# Bundle the model for offline transcription.
ARG WHISPER_MODEL=small
ENV CUTSO_WHISPER_MODEL=${WHISPER_MODEL} \
    CUTSO_WHISPER_DIR=/opt/whisper-models
RUN python3 -c "import os; from faster_whisper import WhisperModel; WhisperModel(os.environ['CUTSO_WHISPER_MODEL'], device='cpu', compute_type='int8', download_root='/opt/whisper-models')"

FROM transcription AS pyautoflip-model
# Saliency uses only the face detector from InsightFace's buffalo_s pack.
RUN curl -fsSL --retry 3 https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_s.zip -o /tmp/buffalo_s.zip \
 && python3 -c "import zipfile; zipfile.ZipFile('/tmp/buffalo_s.zip').extract('det_500m.onnx', '/opt/buffalo_s')" \
 && echo "5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a  /opt/buffalo_s/det_500m.onnx" | sha256sum -c - \
 && rm /tmp/buffalo_s.zip

FROM transcription AS cutso-base
ARG CUTSO_INSTALL_OPENCV=1
RUN --mount=type=cache,target=/root/.cache/pip if [ "${CUTSO_INSTALL_OPENCV}" = "1" ]; then \
      /opt/venv/bin/pip install 'opencv-python-headless>=4.8,<5' \
      && /opt/venv/bin/python -c "import cv2; print(cv2.__version__)"; \
    fi

# Package PyAutoFlip framing engine with CPU-only PyTorch.
RUN --mount=type=cache,target=/root/.cache/pip /usr/bin/python3 -m venv /opt/framing \
 && /opt/framing/bin/pip install --upgrade pip \
 && /opt/framing/bin/pip install --index-url https://download.pytorch.org/whl/cpu torch==2.11.0 torchvision==0.26.0 \
 && /opt/framing/bin/pip install pyautoflip==0.2.1
ENV CUTSO_PYAUTOFLIP_BIN=/opt/framing/bin/pyautoflip
RUN "$CUTSO_PYAUTOFLIP_BIN" reframe --help >/dev/null

RUN --mount=type=bind,source=scripts/enable_pyautoflip_layout.py,target=/tmp/layout.py /opt/framing/bin/python /tmp/layout.py
COPY --from=pyautoflip-model /opt/buffalo_s /root/.insightface/models/buffalo_s
COPY --from=whisper-model /opt/whisper-models /opt/whisper-models
ARG WHISPER_MODEL=small
ENV CUTSO_WHISPER_MODEL=${WHISPER_MODEL} \
    CUTSO_WHISPER_DIR=/opt/whisper-models

FROM cutso-base AS cutso-app
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

COPY server.ts tsconfig.json ./
COPY src/ ./src/
RUN npm run build
COPY public/ ./public/
COPY scripts/ ./scripts/
COPY LICENSE metadata.json ./

RUN groupadd --system --gid 10001 cutso \
 && useradd --system --uid 10001 --gid cutso --home-dir /home/cutso --create-home cutso \
 && mkdir -p /data /home/cutso/.insightface/models \
 && cp -r /root/.insightface/models/buffalo_s /home/cutso/.insightface/models/buffalo_s \
 && chmod -R a+rX /opt/venv /opt/framing /opt/whisper-models \
 && chown -R cutso:cutso /app /data /home/cutso \
 && cp /app/scripts/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh \
 && chmod 0755 /usr/local/bin/docker-entrypoint.sh

ENV NODE_ENV=production \
    HOME=/home/cutso \
    CUTSO_DATA=/data \
    PORT=3000
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/config || exit 1

ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node_modules/.bin/tsx", "server.ts"]
