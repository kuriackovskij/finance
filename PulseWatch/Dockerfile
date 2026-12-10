# ───── build the web UI ─────
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY server ./server
COPY web ./web
RUN npm run build

# ───── runtime ─────
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl tini ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    PW_DATA_DIR=/data \
    PW_PORT=8443 \
    PW_HOST=0.0.0.0
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server ./server
COPY seed ./seed
COPY agent/pw_watch.py ./agent/pw_watch.py
COPY --from=build /app/web/dist ./web/dist
COPY docker/entrypoint.sh /usr/local/bin/pulsewatch-entrypoint
RUN chmod 755 /usr/local/bin/pulsewatch-entrypoint && mkdir -p /data && chown -R node:node /data
# All state lives in /data — mount a host folder there (see docker-compose.yml). The app itself runs as "node";
# the entrypoint only fixes folder ownership as root, then drops privileges.
VOLUME ["/data"]
EXPOSE 8443
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const m=process.env.PW_TLS==='off'?require('http'):require('https');m.get({host:'127.0.0.1',port:process.env.PW_PORT||8443,path:'/api/health',rejectUnauthorized:false},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/pulsewatch-entrypoint"]
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.ts"]
