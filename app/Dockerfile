# LeadJin — production container (alternate path; the live release channel is systemd + tsx).
#
# The server is TypeScript and is run by tsx, exactly as the live systemd unit runs it.
# This image builds the Vite frontend only. It does NOT compile the server to JS.
#
# Build:  docker build -t leadjin:app .
# Run:    docker run --rm -p 3001:3001 --env-file .env leadjin:app

# ---- Stage 1: builder (frontend only) ----
FROM node:20-alpine AS builder

WORKDIR /app

# Copy manifests first for layer-cache efficiency
COPY package*.json ./
RUN npm ci

# Copy full source and build the frontend
COPY . .
RUN npm run build          # vite build -> /app/dist (assets, index.html, public/ copies)

# ---- Stage 2: production ----
FROM node:20-alpine AS production

# curl for the healthcheck, Chromium for the puppeteer-based services
# (proposal rendering, LinkedIn hunting, stealth extraction). Build tools stay
# because better-sqlite3 must be able to rebuild locally if no prebinary matches.
RUN apk add --no-cache \
    curl \
    chromium \
    nss \
    freetype \
    harfbuzz \
    ca-certificates \
    ttf-freefont \
    font-noto-emoji \
    python3 \
    make \
    g++

# Tell Puppeteer to use the system Chromium instead of downloading its own
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
# Alpine's chromium package installs /usr/bin/chromium (not chromium-browser).
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

WORKDIR /app

ENV NODE_ENV=production
# Internal port — matches server.ts default and the PORT env var
ENV PORT=3001
# Explicit project root: serves /app/dist and never depends on the caller's cwd.
ENV LEADJIN_PROJECT_ROOT=/app
# Keep the SQLite file on the data path (docker-compose mounts ./data here).
ENV DATABASE_PATH=/app/data/leadjin.db

COPY package*.json ./
# tsx is a runtime dependency in package.json (the start script and the CMD
# below execute server.ts through it), so --omit=dev keeps it. Vite stays a
# devDependency: server.ts imports it dynamically in the dev branch only.
# No tsc step: tsconfig.server.json is not the build of record, and a
# compiled dist/ would mix server JS with the frontend assets.
RUN npm ci --omit=dev

# Copy built frontend and the server source that tsx executes
COPY --from=builder /app/dist ./dist
COPY src ./src
COPY server.ts ./server.ts

# Pre-create the data directory and set correct ownership before
# dropping to the non-root node user
RUN mkdir -p /app/data && chown -R node:node /app

USER node

EXPOSE 3001

# Health check against the Express /api/health endpoint
HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 \
    CMD curl -sf http://127.0.0.1:3001/api/health || exit 1

# Same interpreter entry point as the live systemd unit: tsx runs server.ts.
CMD ["node", "./node_modules/tsx/dist/cli.cjs", "server.ts"]