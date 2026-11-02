# ----------------------------------------------------
# Stage 1: Build & Compile TypeScript
# ----------------------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app

# 1. Install & build shared module
COPY shared ./shared
WORKDIR /app/shared
RUN npm install --ignore-scripts && npm run build

# 2. Build notification-service
WORKDIR /app/service
ENV NODE_PATH=/app/shared/node_modules
COPY notification-service/package*.json ./
RUN npm install --ignore-scripts
COPY notification-service ./
RUN npm run build

# ----------------------------------------------------
# Stage 2: Minimal Production Runtime
# ----------------------------------------------------
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NODE_PATH=/app/shared/node_modules

# Copy shared module (dist only) & production deps
COPY --from=builder /app/shared/package*.json ./shared/
COPY --from=builder /app/shared/dist ./shared/dist
WORKDIR /app/shared
RUN npm install --omit=dev --ignore-scripts && npm cache clean --force

# Copy service dist & install production deps only
WORKDIR /app/service
COPY --from=builder /app/service/package*.json ./
COPY --from=builder /app/service/dist ./dist
RUN npm install --omit=dev --ignore-scripts && npm cache clean --force

EXPOSE 5006
CMD ["node", "dist/server.js"]
