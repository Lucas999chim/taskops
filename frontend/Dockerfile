FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:8765
ENV NEXT_PUBLIC_API_BASE_URL=$NEXT_PUBLIC_API_BASE_URL
RUN npm run build
# The traced tree carries glibc and wasm sharp builds this musl image cannot
# load. Prune them here so they never enter the runtime layer.
RUN rm -rf \
        .next/standalone/node_modules/@img/sharp-libvips-linux-x64 \
        .next/standalone/node_modules/@img/sharp-linux-x64 \
        .next/standalone/node_modules/@img/sharp-wasm32

FROM node:22-alpine AS runner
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
# The standalone tree already drops the non-musl sharp builds in the builder.
# Remove npm from the runtime; only node server.js is needed.
RUN rm -rf \
        /usr/local/lib/node_modules/npm \
        /usr/local/bin/npm \
        /usr/local/bin/npx
USER nextjs
EXPOSE 43123
CMD ["node", "server.js"]
