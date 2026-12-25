# syntax=docker/dockerfile:1
# Krikbuzz Live — Multi-Stage Production Frontend + Nginx Reverse Proxy Dockerfile
# Build context MUST be the repository root (npm workspaces).

# ---------------------------------------------------------------------------
# Stage 1: Build React + Vite production bundle (incl. PWA precache & SW stamp)
# ---------------------------------------------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json
COPY frontend/package.json ./frontend/package.json
RUN npm ci --workspace=frontend --include-workspace-root

COPY frontend ./frontend
RUN npm --workspace=frontend run build \
  && test -s /app/frontend/dist/index.html \
  && test -s /app/frontend/dist/precache-manifest.json \
  && test -s /app/frontend/dist/manifest.webmanifest \
  && grep -q "Krikbuzz SW Build:" /app/frontend/dist/sw.js

# ---------------------------------------------------------------------------
# Stage 2: Minimal Nginx static server + reverse proxy for /api/* and /ws
# ---------------------------------------------------------------------------
FROM nginx:stable-alpine AS runtime

COPY nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/frontend/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=5 \
  CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:80/nginx-health"]

CMD ["nginx", "-g", "daemon off;"]
