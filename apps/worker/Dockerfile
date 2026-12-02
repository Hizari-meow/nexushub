# syntax=docker/dockerfile:1.7

FROM node:22-alpine AS builder
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@12.9.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/observability/package.json packages/observability/tsconfig.json ./packages/observability/
COPY packages/db/package.json packages/db/tsconfig.json ./packages/db/
COPY apps/worker/package.json apps/worker/tsconfig.json ./apps/worker/
RUN pnpm install --frozen-lockfile --filter @nexushub/worker...

COPY packages/shared/src ./packages/shared/src
COPY packages/observability/src ./packages/observability/src
COPY packages/db/src ./packages/db/src
COPY packages/db/migrations ./packages/db/migrations
COPY apps/worker/src ./apps/worker/src
RUN pnpm --filter @nexushub/worker... build
RUN pnpm --filter @nexushub/worker deploy --prod --legacy /out/worker

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV WORKER_PORT=3102
RUN addgroup -S nexushub && adduser -S nexushub -G nexushub
COPY --from=builder --chown=nexushub:nexushub /out/worker ./
USER nexushub
EXPOSE 3102
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WORKER_PORT||3102)+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
