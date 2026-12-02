# syntax=docker/dockerfile:1.7

FROM node:22-alpine AS builder
WORKDIR /repo
RUN corepack enable && corepack prepare pnpm@12.9.1 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY packages/observability/package.json packages/observability/tsconfig.json ./packages/observability/
COPY apps/gateway/package.json apps/gateway/tsconfig.json ./apps/gateway/
RUN pnpm install --frozen-lockfile --filter @nexushub/gateway...

COPY packages/shared/src ./packages/shared/src
COPY packages/observability/src ./packages/observability/src
COPY apps/gateway/src ./apps/gateway/src
RUN pnpm --filter @nexushub/gateway... build
RUN pnpm --filter @nexushub/gateway deploy --prod --legacy /out/gateway

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV GATEWAY_PORT=3101
RUN addgroup -S nexushub && adduser -S nexushub -G nexushub
COPY --from=builder --chown=nexushub:nexushub /out/gateway ./
USER nexushub
EXPOSE 3101
HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.GATEWAY_PORT||3101)+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
