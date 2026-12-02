# syntax=docker/dockerfile:1.7

FROM node:22-alpine AS builder
WORKDIR /repo
RUN apk add --no-cache python3 make g++
RUN corepack enable && corepack prepare pnpm@12.9.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/observability/package.json packages/observability/tsconfig.json ./packages/observability/
COPY packages/db/package.json packages/db/tsconfig.json ./packages/db/
COPY apps/api/package.json apps/api/tsconfig.json ./apps/api/
RUN pnpm install --frozen-lockfile --filter @nexushub/api...

COPY packages/shared/src ./packages/shared/src
COPY packages/observability/src ./packages/observability/src
COPY packages/db/src ./packages/db/src
COPY packages/db/migrations ./packages/db/migrations
COPY apps/api/src ./apps/api/src
RUN pnpm --filter @nexushub/api... build
RUN pnpm --filter @nexushub/api deploy --prod --legacy /out/api

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV API_PORT=3100
RUN addgroup -S nexushub && adduser -S nexushub -G nexushub
COPY --from=builder --chown=nexushub:nexushub /out/api ./
USER nexushub
EXPOSE 3100
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||3100)+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
