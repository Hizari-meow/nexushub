import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import { createLogger, initTelemetry } from "@nexushub/observability";
import { AppModule } from "./app.module.js";

async function bootstrap(): Promise<void> {
  const telemetry = initTelemetry("nexushub-api");
  const logger = createLogger("nexushub-api");
  const app = await NestFactory.create(AppModule, { logger: false });

  const port = Number(process.env.API_PORT ?? 3100);
  await app.listen(port, "0.0.0.0");
  logger.info({ port }, "NexusHub API started");

  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info("Shutting down NexusHub API");
    await app.close();
    await telemetry.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

void bootstrap();
