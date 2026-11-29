import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import cookieParser from "cookie-parser";
import { AppModule, type AppModuleOptions } from "./app.module.js";

export interface CreateApiAppOptions extends AppModuleOptions {
  allowedOrigins?: string[];
}

export async function createApiApp(options: CreateApiAppOptions = {}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule.register(options), { logger: false });
  app.use(cookieParser());

  const allowedOrigins =
    options.allowedOrigins ??
    (process.env.ALLOWED_WS_ORIGINS ?? "http://127.0.0.1:3005,http://localhost:3005")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-CSRF-Token"],
  });

  return app;
}
