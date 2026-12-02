import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import cookieParser from "cookie-parser";
import type { NextFunction, Request, Response } from "express";
import { AppModule, type AppModuleOptions } from "./app.module.js";

export interface CreateApiAppOptions extends AppModuleOptions {
  allowedOrigins?: string[];
}

export async function createApiApp(options: CreateApiAppOptions = {}): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(options), {
    logger: false,
    bodyParser: false,
  });

  const maxBodySize = process.env.API_MAX_BODY_SIZE ?? "1mb";
  if (process.env.TRUST_PROXY !== "false") {
    app.set("trust proxy", 1);
  }
  app.disable("x-powered-by");
  app.useBodyParser("json", { limit: maxBodySize });
  app.useBodyParser("urlencoded", { extended: true, limit: "256kb" });
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
  });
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
