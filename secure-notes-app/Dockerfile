# Multi-stage production-hardened Dockerfile for Secure Notes App
FROM node:20-alpine AS base

# Install curl for health checking
RUN apk add --no-cache curl

WORKDIR /usr/src/app

# Copy dependency manifests
COPY package*.json ./

# Install only production dependencies
RUN npm ci --omit=dev

# Copy application source code
COPY . .

# Set non-root user permissions
RUN chown -R node:node /usr/src/app
USER node

# Application metadata
ENV NODE_ENV=production
ENV PORT=4000
EXPOSE 4000

# Container-level health check directive
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:4000/health || exit 1

CMD ["node", "src/server.js"]
