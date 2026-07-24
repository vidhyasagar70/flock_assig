# ────────────────────────────────────────────────────────────────────────────
# Build stage — install production deps
# ────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine AS deps

WORKDIR /app

# Copy manifests first for better layer caching
COPY package*.json ./

# Install production dependencies only
RUN npm ci --omit=dev --ignore-scripts

# ────────────────────────────────────────────────────────────────────────────
# Runtime stage — lean final image
# ────────────────────────────────────────────────────────────────────────────
FROM node:20-alpine AS runtime

# Non-root user for security
RUN addgroup -S flock && adduser -S flock -G flock

WORKDIR /app

# Copy pre-built node_modules from deps stage
COPY --from=deps /app/node_modules ./node_modules

# Copy application source
COPY src ./src
COPY openapi.json ./

# Fix ownership
RUN chown -R flock:flock /app

USER flock

EXPOSE 3000

# Health check — used by Docker and docker-compose
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -qO- http://localhost:3000/health || exit 1

CMD ["node", "src/index.js"]
