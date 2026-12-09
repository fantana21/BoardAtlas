# The GitHub Action's image: KiCad 10 (kicad-cli) plus Python and git.
FROM kicad/kicad:10.0.0

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY src /opt/boardatlas/src
COPY action/entrypoint.sh /usr/local/bin/boardatlas-action
RUN chmod +x /usr/local/bin/boardatlas-action
ENV PYTHONPATH=/opt/boardatlas/src

ENTRYPOINT ["/usr/local/bin/boardatlas-action"]
