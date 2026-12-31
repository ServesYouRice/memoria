# The base is pinned by digest. Raise the tag and the digest together, in both
# stages.
FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS source

WORKDIR /app
RUN npm install --global pnpm@11.29.1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile

COPY . .

FROM source AS build

# Hermetic, non-secret values used only while compiling route modules. Runtime
# configuration is injected by Compose and is not copied from this stage.
ENV NODE_ENV=production \
    DATABASE_URL=postgresql://build:build@localhost:5432/build \
    AUTH_URL=http://localhost:3000 \
    AUTH_SECRET=build-auth-secret-0123456789-abcdef \
    REDIS_URL=redis://localhost:6379 \
    APP_BOOTSTRAP_TOKEN=build-bootstrap-token-123456789 \
    INTERNAL_OPERATIONS_TOKEN=build-operations-token-0123456789-abcdef \
    MODEL_CREDENTIAL_ENCRYPTION_KEY=build-model-key-abcdef-0123456789 \
    EMAIL_PROVIDER=sendgrid \
    EMAIL_FROM=build@memoria.example \
    EMAIL_SENDER_VERIFIED=true \
    EMAIL_DELIVERY_PROBE_TO=operator@memoria.example \
    SENDGRID_API_KEY=build-sendgrid-key \
    UPLOAD_STORAGE=s3 \
    S3_BUCKET=build \
    S3_REGION=us-east-1 \
    S3_ENDPOINT=http://localhost:9000 \
    S3_ACCESS_KEY_ID=build \
    S3_SECRET_ACCESS_KEY=build-secret

# What only the build needs stays out of the image (IMP-144, IMP-156):
# - webpack's build cache (~1 GB) and the build trace;
# - the packages' source maps and TypeScript files (~430 MB): no process starts
#   with --enable-source-maps, and Node runs no TypeScript in node_modules;
# - Prisma's query compilers for other databases (~50 MB);
# - Next's compiler (SWC, ~100 MB), which `next build` alone loads;
# - the icon package (one module per icon): the build has already copied the
#   icons in use into .next.
RUN pnpm db:generate && pnpm build && pnpm prune --prod --ignore-scripts \
  && rm -rf .next/cache .next/trace .next/trace-build \
  && find node_modules -type f \( -name '*.map' -o -name '*.ts' -o -name '*.tsx' \
    -o -name '*.mts' -o -name '*.cts' \) -delete \
  && find node_modules/.pnpm/@prisma+client@*/ -type f \
    -name 'query_compiler_*' ! -name '*.postgresql.*' -delete \
  && rm -rf node_modules/@mui/icons-material \
    node_modules/.pnpm/@mui+icons-material@* node_modules/.pnpm/@next+swc-*

FROM node:26.15.1-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS runtime

ENV NODE_ENV=production
# server.ts binds the interface HOSTNAME names, and the container runtime
# would otherwise set HOSTNAME to the container's own name.
ENV HOSTNAME=0.0.0.0
WORKDIR /app
# The release scan (scripts/release.mjs) stops on a fixable high or critical
# finding anywhere in this image, not only in the app's own packages. So this
# stage takes the Alpine fixes published since the base image was built, and
# removes npm once it has installed pnpm: nothing here runs npm, and the
# packages it bundles are scanned like any others.
RUN apk upgrade --no-cache \
  && npm install --global pnpm@11.29.1 \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm \
  && addgroup -S memoria \
  && adduser -S memoria -G memoria \
  && mkdir -p /data/uploads \
  && chown memoria:memoria /data/uploads
# /data/uploads is the small set-up's upload volume (UPLOAD_LOCAL_DIR,
# IMP-100); a new named volume takes this owner from the image.

COPY --from=build --chown=memoria:memoria /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build --chown=memoria:memoria /app/node_modules ./node_modules
COPY --from=build --chown=memoria:memoria /app/.next ./.next
COPY --from=build --chown=memoria:memoria /app/dist ./dist
COPY --from=build --chown=memoria:memoria /app/public ./public
# Help shows the phone guide from this file, its single source (IMP-092).
COPY --from=build --chown=memoria:memoria /app/docs/integrations ./docs/integrations
COPY --from=build --chown=memoria:memoria /app/prisma ./prisma
# Prisma 7 reads the migrate datasource URL from prisma.config.ts, so the
# `migrate` service needs it inside the runtime image.
COPY --from=build --chown=memoria:memoria /app/prisma.config.ts ./prisma.config.ts
COPY --from=build --chown=memoria:memoria /app/scripts ./scripts
# Runtime scripts import these plain-JS modules from src/ (shared with the app).
COPY --from=build --chown=memoria:memoria /app/src/lib/uploads/s3-client.mjs ./src/lib/uploads/s3-client.mjs
# s3-client.mjs imports it; without it web, sync and worker fail at start.
COPY --from=build --chown=memoria:memoria /app/src/lib/uploads/s3-endpoint.mjs ./src/lib/uploads/s3-endpoint.mjs
COPY --from=build --chown=memoria:memoria /app/src/lib/operations/setup-fixes.mjs ./src/lib/operations/setup-fixes.mjs

# The commit this image was built from (scripts/release.mjs passes it): the
# label is what a deployment checks, and error reports and traces carry the
# same value as their release. Empty in a build that names no commit.
ARG REVISION=""
LABEL org.opencontainers.image.source="https://github.com/ServesYouRice/memoria" \
      org.opencontainers.image.revision="${REVISION}"
ENV SENTRY_RELEASE="${REVISION}"

USER memoria
EXPOSE 3000
CMD ["node", "scripts/start-server.mjs"]
