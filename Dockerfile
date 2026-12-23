FROM node:22-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --registry=https://registry.npmjs.org \
    && npm cache clean --force

COPY server.js venues.js venues.json ./
COPY adapters ./adapters
COPY public ./public

RUN mkdir -p data && chown node:node data
USER node

EXPOSE 8787

CMD ["node", "server.js"]
