# syntax=docker/dockerfile:1
# Krikbuzz Live — Multi-Stage Production Backend Dockerfile
# Build context MUST be the repository root (npm workspaces).
# Targets:
#   - migrator : dedicated one-shot Prisma migrate deploy image (non-root)
#   - runtime  : minimal production backend image (zero devDependencies or frontend deps)

FROM node:22-alpine AS base
WORKDIR /app

# ---------------------------------------------------------------------------
# Stage 1: Install backend workspace dependencies (incl. Prisma CLI & TS)
# ---------------------------------------------------------------------------
FROM base AS deps
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json
COPY frontend/package.json ./frontend/package.json
RUN npm ci --workspace=backend --include-workspace-root

# ---------------------------------------------------------------------------
# Stage 2: Generate Prisma Client & compile backend TypeScript -> JavaScript
# ---------------------------------------------------------------------------
FROM deps AS builder
COPY backend/tsconfig.json backend/tsconfig.build.json backend/prisma.config.ts ./backend/
COPY backend/prisma ./backend/prisma
COPY backend/src ./backend/src
RUN npm --workspace=backend run prisma:generate && npm --workspace=backend run build

# ---------------------------------------------------------------------------
# Stage 3: Dedicated one-shot migration target (runs prisma migrate deploy)
# ---------------------------------------------------------------------------
FROM deps AS migrator
ENV NODE_ENV=production
COPY backend/prisma.config.ts ./backend/prisma.config.ts
COPY backend/prisma ./backend/prisma
USER node
WORKDIR /app/backend
CMD ["../node_modules/.bin/prisma", "migrate", "deploy"]

# ---------------------------------------------------------------------------
# Stage 4: Production runtime dependencies only (excludes Prisma CLI, TS, Vitest)
# ---------------------------------------------------------------------------
FROM base AS prod-deps
COPY package.json package-lock.json ./
COPY backend/package.json ./backend/package.json
COPY frontend/package.json ./frontend/package.json
RUN npm ci --workspace=backend --include-workspace-root --omit=dev && npm cache clean --force

# ---------------------------------------------------------------------------
# Stage 5: Final minimal runtime image (non-root, exec-form CMD for SIGTERM)
# ---------------------------------------------------------------------------
FROM base AS runtime
ENV NODE_ENV=production
ENV PORT=4000

COPY --from=prod-deps --chown=node:node /app/package.json ./package.json
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/backend/package.json ./backend/package.json
COPY --from=builder --chown=node:node /app/backend/dist ./backend/dist

USER node
WORKDIR /app/backend
EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/server.js"]
