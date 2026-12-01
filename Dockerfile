# syntax=docker/dockerfile:1
# Pulse image: build with the full toolchain, run on plain Alpine with a stripped Node binary
# and production dependencies only. Works with a read-only root filesystem (only /tmp needs to be writable).

ARG NODE_IMAGE=node:24-alpine
ARG RUNTIME_IMAGE=alpine:3.24

# ---- build: compile TypeScript to dist/ ----
FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
# pre/postbuild (scripts/vendor.mjs) vendors htmx + fonts into src/web/public and copies it to dist/web/public;
# the explicit copy keeps that guarantee even if the hooks change.
RUN npm run build \
 && mkdir -p dist/web \
 && cp -R src/web/public/. dist/web/public/

# ---- deps: production node_modules only, without typings/sourcemaps/docs ----
FROM ${NODE_IMAGE} AS deps
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.cts' -o -name '*.d.mts' -o -name '*.md' -o -name '*.markdown' \) -delete \
 && npm cache clean --force

# ---- node: the same Node binary as the build stage, symbols stripped (~128 MB -> ~110 MB) ----
FROM ${NODE_IMAGE} AS node
RUN apk add --no-cache binutils && strip /usr/local/bin/node && /usr/local/bin/node -e 'process.exit(0)'

# ---- runtime ----
FROM ${RUNTIME_IMAGE} AS runtime
RUN apk add --no-cache libstdc++ \
 && addgroup -S -g 10001 pulse \
 && adduser -S -D -H -u 10001 -G pulse -s /sbin/nologin pulse
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY package.json ./
COPY --from=deps /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000
USER pulse:pulse
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
CMD ["node", "dist/server.js"]
