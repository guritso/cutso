FROM node:22-slim

# Install ffmpeg (with libass for subtitle burn-in), fonts, curl, CA certs, and python3 (for yt-dlp)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core ca-certificates curl python3 \
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod a+rx /usr/local/bin/yt-dlp \
 && yt-dlp --version \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Node.js dependencies
COPY package*.json ./
RUN npm install --no-audit --no-fund

# Copy application source
COPY tsconfig.json server.ts ./
COPY src ./src
COPY public ./public

# Type-check during image build
RUN npm run build

# Default runtime paths (non-secret; configure secrets via Dokploy / .env)
ENV CUTSO_DATA=/data \
    PORT=3000 \
    NODE_ENV=production

VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/config').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Single process: Express serves the web UI, REST API, render/scheduler workers, and /mcp
CMD ["npm", "run", "start"]
