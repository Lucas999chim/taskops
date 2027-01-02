FROM node:22.24.0-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM node:22.24.0-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8765
ENV NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL
RUN npm run build
# The app does not use next/image or next/font, so the standalone server never
# needs sharp, its @img/@emnapi platform packages, detect-libc, semver, or the
# font metric table. Prune them (including every non-musl sharp build) and the
# server source maps before the runtime copy.
RUN rm -rf \
        .next/standalone/node_modules/sharp \
        .next/standalone/node_modules/@img \
        .next/standalone/node_modules/@emnapi \
        .next/standalone/node_modules/detect-libc \
        .next/standalone/node_modules/semver \
        .next/standalone/node_modules/next/dist/server/capsize-font-metrics.json \
    && find .next/standalone -type f -name '*.map' -delete

FROM node:22.24.0-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=43123 \
    HOSTNAME=0.0.0.0
RUN addgroup --system --gid 1001 nodejs \
    && adduser --system --uid 1001 --ingroup nodejs nextjs
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
# The builder already pruned sharp, unused Next payloads, and source maps from
# the standalone tree. Remove npm from the runtime; only node server.js is needed.
RUN rm -rf \
        /usr/local/lib/node_modules/npm \
        /usr/local/bin/npm \
        /usr/local/bin/npx
USER nextjs
EXPOSE 43123
HEALTHCHECK --interval=15s --timeout=3s --start-period=15s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:43123/login').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server.js"]
