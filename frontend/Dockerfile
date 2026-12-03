# ----------------------------------------------------
# Stage 1: Dependencies
# ----------------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app
COPY frontend/package*.json ./
RUN npm install --ignore-scripts

# ----------------------------------------------------
# Stage 2: Builder
# ----------------------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY frontend ./
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production

# The /api and /uploads rewrites are resolved at build time and baked into the
# route manifest, so the target has to be the address the container can reach.
# The local .env that lands in the build context names 127.0.0.1, which inside
# the container is the container itself: every proxied request would answer
# 500 and every category tile would fall back to its placeholder glyph.
ARG API_GATEWAY_INTERNAL_URL=http://api-gateway:5000
ENV API_GATEWAY_INTERNAL_URL=$API_GATEWAY_INTERNAL_URL

RUN npm run build

# ----------------------------------------------------
# Stage 3: Runner (Minimal Production Image)
# ----------------------------------------------------
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

# The standalone output copies the build-context .env into the image, which
# would carry the developer's secrets with it. Everything the server needs at
# runtime comes from the container environment instead, the same way the other
# services get theirs.
RUN rm -f /app/.env

EXPOSE 3000
CMD ["node", "server.js"]
