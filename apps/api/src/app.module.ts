import { type DynamicModule, Module } from "@nestjs/common";
import { Redis } from "ioredis";
import type { Pool } from "pg";
import { createServiceMetrics, initTelemetry } from "@nexushub/observability";
import { AuthController } from "./auth/auth.controller.js";
import { AuthGuard, CsrfGuard, RolesGuard } from "./auth/auth.guards.js";
import { AuthService } from "./auth/auth.service.js";
import { PasswordService } from "./auth/password.service.js";
import { RateLimitService } from "./auth/rate-limit.service.js";
import { TokenService } from "./auth/token.service.js";
import { ChatController } from "./chat/chat.controller.js";
import { ChatService } from "./chat/chat.service.js";
import { InternalChatController } from "./chat/internal-chat.controller.js";
import {
  createAppPoolFromEnv,
  createAuthPoolFromEnv,
  DatabaseService,
  DB_APP_POOL,
  DB_AUTH_POOL,
} from "./database/database.service.js";
import { API_METRICS, API_REDIS } from "./health/health.constants.js";
import { HealthController } from "./health/health.controller.js";
import { OutboxService, API_TRACER } from "./outbox/outbox.service.js";
import { DocsController } from "./docs/docs.controller.js";
import { DocsService } from "./docs/docs.service.js";
import { InternalDocsController } from "./docs/internal-docs.controller.js";
import { WikiController } from "./wiki/wiki.controller.js";
import { WikiService } from "./wiki/wiki.service.js";
import { WorkspaceController } from "./workspace/workspace.controller.js";
import { WorkspaceService } from "./workspace/workspace.service.js";

export interface AppModuleOptions {
  appPool?: Pool;
  authPool?: Pool;
  redis?: Redis;
}

@Module({
  controllers: [
    HealthController,
    AuthController,
    WorkspaceController,
    ChatController,
    InternalChatController,
    DocsController,
    InternalDocsController,
    WikiController,
  ],
  providers: [
    {
      provide: DB_APP_POOL,
      useFactory: () => createAppPoolFromEnv(),
    },
    {
      provide: DB_AUTH_POOL,
      useFactory: () => createAuthPoolFromEnv(),
    },
    {
      provide: API_REDIS,
      useFactory: () => {
        const host = process.env.REDIS_HOST ?? "127.0.0.1";
        const port = Number(process.env.REDIS_PORT ?? 6382);
        return new Redis({ host, port, lazyConnect: true });
      },
    },
    {
      provide: API_METRICS,
      useFactory: () => createServiceMetrics("nexushub-api"),
    },
    {
      provide: API_TRACER,
      useFactory: () => initTelemetry("nexushub-api").tracer,
    },
    DatabaseService,
    OutboxService,
    PasswordService,
    TokenService,
    RateLimitService,
    AuthService,
    AuthGuard,
    RolesGuard,
    CsrfGuard,
    WorkspaceService,
    ChatService,
    DocsService,
    WikiService,
  ],
  exports: [
    DatabaseService,
    OutboxService,
    AuthService,
    WorkspaceService,
    ChatService,
    DocsService,
    WikiService,
    TokenService,
    PasswordService,
  ],
})
export class AppModule {
  static register(options: AppModuleOptions = {}): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        AuthController,
        WorkspaceController,
        ChatController,
        InternalChatController,
        DocsController,
        InternalDocsController,
        WikiController,
      ],
      providers: [
        options.appPool
          ? { provide: DB_APP_POOL, useValue: options.appPool }
          : { provide: DB_APP_POOL, useFactory: () => createAppPoolFromEnv() },
        options.authPool
          ? { provide: DB_AUTH_POOL, useValue: options.authPool }
          : { provide: DB_AUTH_POOL, useFactory: () => createAuthPoolFromEnv() },
        options.redis
          ? { provide: API_REDIS, useValue: options.redis }
          : {
              provide: API_REDIS,
              useFactory: () => {
                const host = process.env.REDIS_HOST ?? "127.0.0.1";
                const port = Number(process.env.REDIS_PORT ?? 6382);
                return new Redis({ host, port, lazyConnect: true });
              },
            },
        {
          provide: API_METRICS,
          useFactory: () => createServiceMetrics("nexushub-api"),
        },
        {
          provide: API_TRACER,
          useFactory: () => initTelemetry("nexushub-api").tracer,
        },
        DatabaseService,
        OutboxService,
        PasswordService,
        TokenService,
        RateLimitService,
        AuthService,
        AuthGuard,
        RolesGuard,
        CsrfGuard,
        WorkspaceService,
        ChatService,
        DocsService,
        WikiService,
      ],
      exports: [
        DatabaseService,
        OutboxService,
        AuthService,
        WorkspaceService,
        ChatService,
        DocsService,
        WikiService,
        TokenService,
        PasswordService,
      ],
    };
  }
}
