# The BoardAtlas server (docs/server.md). From the repository root:
#   docker compose -f server/compose.yaml up -d --build
FROM python:3.12-slim

WORKDIR /opt/boardatlas
COPY pyproject.toml README.md LICENSE ./
COPY src ./src
RUN pip install --no-cache-dir ".[server]" \
 && useradd --system --uid 10001 --home-dir /data atlas \
 && mkdir /data && chown atlas /data

USER atlas
ENV BOARDATLAS_DATA=/data
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=1m CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz')"
CMD ["boardatlas-server", "serve", "--host", "0.0.0.0", "--port", "8000"]
