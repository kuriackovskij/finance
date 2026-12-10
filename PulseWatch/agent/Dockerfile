FROM node:24-bookworm-slim
WORKDIR /agent
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY agent.ts ./
USER node
ENTRYPOINT ["node", "agent.ts"]
