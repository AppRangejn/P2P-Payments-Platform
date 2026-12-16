# Multi-stage build: dev dependencies and sources stay in the build stage,
# the runtime image has only production deps + compiled JS and runs as non-root.

FROM node:20-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Files stay root-owned (read-only for the app user): the process cannot modify its own code.
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3002
# Migrations first (advisory-locked, safe with several replicas), then the app.
# `exec` keeps node as PID 1 so it receives SIGTERM.
CMD ["sh", "-c", "node dist/database/migrate.js && exec node dist/main"]
