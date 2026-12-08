# YouTubeTranscript-MiniSaaS MCP Server (stdio)
# Multi-stage build for minimal image size

FROM node:22.23.4-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Release stage
FROM node:22.23.4-alpine AS release

WORKDIR /app

COPY --chown=node:node --from=builder /app/dist ./dist
COPY --chown=node:node --from=builder /app/package.json ./
COPY --chown=node:node --from=builder /app/package-lock.json ./

RUN npm ci --omit=dev --ignore-scripts && chown -R node:node /app

ENV NODE_ENV=production
USER node

# MCP stdio: no exposed port, uses stdin/stdout
ENTRYPOINT ["node", "dist/index.js"]
