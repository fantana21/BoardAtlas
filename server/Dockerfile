# The BoardAtlas server's images (docs/server.md), published as ghcr.io/fantana21/boardatlas-server
# on every release; to build one from a checkout:
#   docker compose -f server/compose.yaml -f server/compose.build.yaml up -d --build
# Two images:
#   server (the default): collects atlases (release files, CI artifacts, a folder, uploads);
#   kicad: also builds them itself from the watched repositories' commits. It brings KiCad 10
#          and a virtual display for KiCad's schematic importer (Altium designs), so it is
#          several GB. Published with the tag suffix -kicad; to build it, BOARDATLAS_IMAGE=kicad, or:
#          docker build -f server/Dockerfile --target kicad .

FROM kicad/kicad:10.0.0 AS kicad
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-venv ca-certificates xvfb xauth xdotool \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/boardatlas
COPY pyproject.toml README.md LICENSE ./
COPY src ./src
# KiCad's own Python packages stay reachable for the builds (--system-site-packages)
# the image's user gets the same id as in the plain image, so both can use the same data volume
RUN python3 -m venv --system-site-packages /opt/venv \
 && /opt/venv/bin/pip install --no-cache-dir ".[server]" \
 && groupmod -g 10001 kicad && usermod -u 10001 -g 10001 kicad && chown -R kicad:kicad /home/kicad \
 && mkdir /data && chown kicad:kicad /data
# builds run a repository's own commands as this user: it must not become root (the base
# image lets the sudo group do so without a password), or a build could change the server itself
RUN gpasswd -d kicad sudo && ! su kicad -s /bin/sh -c "sudo -n true" 2>/dev/null
# the image's user: KiCad's settings in its home are what kicad-cli starts from
USER kicad
ENV PATH=/opt/venv/bin:$PATH BOARDATLAS_DATA=/data
VOLUME /data
EXPOSE 8000
HEALTHCHECK --interval=1m CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz')"
CMD ["boardatlas-server", "serve", "--host", "0.0.0.0", "--port", "8000"]

FROM python:3.12-slim AS server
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
