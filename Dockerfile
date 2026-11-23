FROM node:24-slim AS node

FROM python:3.12-slim
# ffmpeg (com libass) para renderizar, fontes para as legendas
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# node é o runtime de JavaScript que o yt-dlp usa para links do YouTube
COPY --from=node /usr/local/bin/node /usr/local/bin/node

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY cutso ./cutso

# caminhos padrão (não são segredos); tudo o mais vem do ambiente do Dokploy
ENV CUTSO_DATA=/data \
    HF_HOME=/data/hf \
    PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:8000/api/config', timeout=4)"

# um único processo: a fila de renders e o agendador rodam como threads dentro dele
CMD ["uvicorn", "cutso.api:app", "--host", "0.0.0.0", "--port", "8000"]
