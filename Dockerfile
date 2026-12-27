FROM node:22-bookworm-slim
COPY requirements-apple-drm.txt /tmp/requirements-apple-drm.txt
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/apple-drm \
    && /opt/apple-drm/bin/pip install --no-cache-dir --disable-pip-version-check -r /tmp/requirements-apple-drm.txt
WORKDIR /app
COPY package.json ./
COPY scripts ./scripts
COPY server ./server
COPY plugins ./plugins
RUN node scripts/build_plugins.mjs
ENV HOST=0.0.0.0
ENV PORT=47900
ENV APPLE_DRM_PYTHON=/opt/apple-drm/bin/python
EXPOSE 47900
CMD ["node", "server/hub_server.mjs"]
