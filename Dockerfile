FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY scripts ./scripts
COPY server ./server
COPY plugins ./plugins
RUN node scripts/build_plugins.mjs
ENV HOST=0.0.0.0
ENV PORT=47900
EXPOSE 47900
CMD ["node", "server/hub_server.mjs"]
