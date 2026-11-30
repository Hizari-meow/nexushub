import crypto from "node:crypto";
import os from "node:os";
import type { AddressInfo } from "node:net";
import { Redis } from "ioredis";
import { Pool } from "pg";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { createApiApp } from "@nexushub/api";
import { createGatewayServer, DOC_MSG_CTRL, DOC_MSG_SYNC, WsClient } from "@nexushub/gateway";
import { createLogger, createServiceMetrics } from "@nexushub/observability";
import { compactDocumentUpdates } from "@nexushub/worker";
import {
  startPostgresTestEnv,
  startRedisTestContainer,
} from "../tests/integration/helpers/containers.ts";

function quantile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

function median(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  if (s.length % 2 === 1) return Number(s[mid]!.toFixed(2));
  return Number(((s[mid - 1]! + s[mid]!) / 2).toFixed(2));
}

function makeUpdateSequence(count: number): Buffer[] {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment("default");
  const p = new Y.XmlElement("paragraph");
  const txt = new Y.XmlText();
  p.insert(0, [txt]);
  frag.insert(0, [p]);
  const updates: Buffer[] = [];
  ydoc.on("update", (u: Uint8Array) => {
    updates.push(Buffer.from(u));
  });
  for (let i = 0; i < count; i++) {
    ydoc.transact(() => {
      txt.insert(txt.length, "a");
    });
  }
  return updates;
}

async function main() {
  const cpus = os.cpus();
  console.log("=== GD4a Collaborative Docs Benchmark Environment ===");
  console.log({
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCores: cpus.length,
    totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
    nodeVersion: process.version,
    pid: process.pid,
  });

  const [pgEnv, redisEnv] = await Promise.all([startPostgresTestEnv(), startRedisTestContainer()]);
  const pgHost = pgEnv.container.getHost();
  const pgPort = pgEnv.container.getPort();
  const pgDb = pgEnv.container.getDatabase();

  const apiAppPool = new Pool({
    connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 15,
  });
  const apiAuthPool = new Pool({
    connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
    max: 5,
  });
  const apiRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
  const gwRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
  const gwRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
  const allowedOrigin = "http://127.0.0.1:3005";

  const apiApp = await createApiApp({
    authPool: apiAuthPool,
    appPool: apiAppPool,
    redis: apiRedis,
    allowedOrigins: [allowedOrigin],
  });
  await apiApp.listen(0, "127.0.0.1");
  const apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

  const gw = createGatewayServer({
    gwId: "gw-bench-1",
    redis: gwRedis,
    redisSub: gwRedisSub,
    metrics: createServiceMetrics("bench-gd4a"),
    logger: createLogger("bench-gd4a"),
    allowedOrigins: [allowedOrigin],
    internalApiUrl: apiBaseUrl,
    heartbeatIntervalMs: 60_000,
    yjsDebounceMs: 400,
    yjsRateLimitMax: 10_000,
  });
  await new Promise<void>((r) => gw.server.listen(0, "127.0.0.1", r));
  const gwUrl = `ws://127.0.0.1:${(gw.server.address() as AddressInfo).port}`;

  try {
    const reg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "bench@acme.local",
          password: "bench secret passphrase",
          displayName: "Bench Owner",
        }),
      })
    ).json()) as { accessToken: string; user: { id: string } };

    const wsRes = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${reg.accessToken}` },
        body: JSON.stringify({ name: "Bench WS" }),
      })
    ).json()) as { workspace: { id: string }; accessToken: string };
    const wsId = wsRes.workspace.id;
    const ownerJwt = wsRes.accessToken;

    // 1. Document Open Latency at 1k, 10k, 50k updates (Before vs After Compaction), 3 runs per scale
    console.log("\n=== 1. Document Open Latency (3+ runs per scale) ===");
    for (const updateCount of [1_000, 10_000, 50_000]) {
      const created = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ title: `Open Bench ${updateCount}` }),
        })
      ).json()) as { id: string };
      const docId = created.id;

      const updates = makeUpdateSequence(updateCount);
      // Bulk insert realistic row-by-row updates in chunks
      const client = await pgEnv.ownerPool.connect();
      try {
        const chunkSize = 2000;
        for (let i = 0; i < updates.length; i += chunkSize) {
          const slice = updates.slice(i, i + chunkSize);
          await client.query(
            `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
             SELECT $1, $2, u, $3 FROM UNNEST($4::bytea[]) AS t(u)`,
            [wsId, docId, reg.user.id, slice],
          );
        }
      } finally {
        client.release();
      }

      const measureOpen = async (): Promise<{ ms: number; bytes: number }> => {
        const t0 = performance.now();
        const res = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}`, {
          headers: { Authorization: `Bearer ${ownerJwt}` },
        });
        const body = (await res.json()) as { stateBase64: string };
        const yd = new Y.Doc();
        const bin = new Uint8Array(Buffer.from(body.stateBase64, "base64"));
        Y.applyUpdate(yd, bin);
        return { ms: performance.now() - t0, bytes: bin.byteLength };
      };

      const uncompactedRuns: number[] = [];
      let stateBytes = 0;
      for (let r = 0; r < 5; r++) {
        const m = await measureOpen();
        uncompactedRuns.push(m.ms);
        stateBytes = m.bytes;
      }

      const tCompact0 = performance.now();
      const compRes = await compactDocumentUpdates(pgEnv.workerPool, wsId, docId);
      const compactMs = Number((performance.now() - tCompact0).toFixed(2));

      const compactedRuns: number[] = [];
      for (let r = 0; r < 5; r++) {
        const m = await measureOpen();
        compactedRuns.push(m.ms);
      }

      console.log({
        updates: updateCount,
        mergedStateBytes: stateBytes,
        uncompactedOpenMedianMs: median(uncompactedRuns),
        uncompactedRangeMs: [
          Number(Math.min(...uncompactedRuns).toFixed(2)),
          Number(Math.max(...uncompactedRuns).toFixed(2)),
        ],
        compactionTimeMs: compactMs,
        mergedCount: compRes.mergedCount,
        compactedOpenMedianMs: median(compactedRuns),
        compactedRangeMs: [
          Number(Math.min(...compactedRuns).toFixed(2)),
          Number(Math.max(...compactedRuns).toFixed(2)),
        ],
      });
    }

    // 2. Two-client Sync Latency p50/p95/p99 (3 runs x 100 edits)
    console.log("\n=== 2. Client-to-Client Yjs Sync Latency (3 runs x 100 updates) ===");
    const syncDoc = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ title: "Sync Latency Doc" }),
      })
    ).json()) as { id: string };

    const openPeer = async () => {
      const tk = (await (
        await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerJwt}` },
        })
      ).json()) as { ticket: string };
      const ws = new WsClient(`${gwUrl}/ws/docs/${syncDoc.id}?ticket=${encodeURIComponent(tk.ticket)}`, {
        headers: { Origin: allowedOrigin },
      });
      const ydoc = new Y.Doc();
      await new Promise<void>((resolve) => {
        ws.on("message", (raw) => {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
          const dec = decoding.createDecoder(new Uint8Array(buf));
          const type = decoding.readVarUint(dec);
          if (type === DOC_MSG_SYNC) {
            const reply = encoding.createEncoder();
            encoding.writeVarUint(reply, DOC_MSG_SYNC);
            syncProtocol.readSyncMessage(dec, reply, ydoc, "remote");
            if (encoding.length(reply) > 1) ws.send(encoding.toUint8Array(reply));
          } else if (type === DOC_MSG_CTRL) {
            const ctrl = JSON.parse(decoding.readVarString(dec)) as { kind?: string };
            if (ctrl.kind === "DOC_READY") resolve();
          }
        });
      });
      return { ws, ydoc };
    };

    const sender = await openPeer();
    const receiver = await openPeer();
    const syncStatsPerRun: Array<{ p50: number; p95: number; p99: number }> = [];
    for (let run = 0; run < 3; run++) {
      const latencies: number[] = [];
      for (let i = 0; i < 100; i++) {
        const marker = `|S:${run}:${i}|`;
        const t0 = performance.now();
        const receivedPromise = new Promise<number>((resolve) => {
          const onUpd = () => {
            const txt = String(receiver.ydoc.getXmlFragment("default").toString());
            if (txt.includes(marker)) {
              receiver.ydoc.off("update", onUpd);
              resolve(performance.now() - t0);
            }
          };
          receiver.ydoc.on("update", onUpd);
        });
        let deltaUpd: Uint8Array = new Uint8Array(0);
        const capUpd = (u: Uint8Array) => {
          deltaUpd = u;
        };
        sender.ydoc.on("update", capUpd);
        sender.ydoc.transact(() => {
          const frag = sender.ydoc.getXmlFragment("default");
          let t: Y.XmlText;
          if (frag.length === 0) {
            const p = new Y.XmlElement("paragraph");
            t = new Y.XmlText();
            p.insert(0, [t]);
            frag.insert(0, [p]);
          } else {
            t = (frag.get(0) as Y.XmlElement).get(0) as Y.XmlText;
          }
          t.insert(t.length, marker);
        });
        sender.ydoc.off("update", capUpd);
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, DOC_MSG_SYNC);
        syncProtocol.writeUpdate(enc, deltaUpd);
        sender.ws.send(encoding.toUint8Array(enc));
        latencies.push(await receivedPromise);
      }
      latencies.sort((a, b) => a - b);
      syncStatsPerRun.push({
        p50: quantile(latencies, 50),
        p95: quantile(latencies, 95),
        p99: quantile(latencies, 99),
      });
    }
    sender.ws.close();
    receiver.ws.close();
    console.log({
      runs: syncStatsPerRun,
      medianP50Ms: median(syncStatsPerRun.map((r) => r.p50)),
      medianP95Ms: median(syncStatsPerRun.map((r) => r.p95)),
      medianP99Ms: median(syncStatsPerRun.map((r) => r.p99)),
    });

    // 3. Gateway RAM per active room (50 rooms x ~10KB state each)
    console.log("\n=== 3. Gateway Room Memory & DB Batch Write Throughput ===");
    if (typeof (globalThis as { gc?: () => void }).gc === "function") {
      (globalThis as { gc: () => void }).gc();
    }
    const memBefore = process.memoryUsage();
    const openSockets: WsClient[] = [];
    for (let r = 0; r < 50; r++) {
      const d = (await (
        await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs`, {
          method: "POST",
          headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
          body: JSON.stringify({ title: `MemRoom ${r}` }),
        })
      ).json()) as { id: string };
      const tk = (await (
        await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${ownerJwt}` },
        })
      ).json()) as { ticket: string };
      const sock = new WsClient(`${gwUrl}/ws/docs/${d.id}?ticket=${encodeURIComponent(tk.ticket)}`, {
        headers: { Origin: allowedOrigin },
      });
      await new Promise<void>((res) => sock.once("open", res));
      openSockets.push(sock);
    }
    await new Promise((r) => setTimeout(r, 300));
    const memAfter = process.memoryUsage();
    console.log({
      rooms: 50,
      heapDeltaMb: Number(((memAfter.heapUsed - memBefore.heapUsed) / 1024 ** 2).toFixed(2)),
      rssDeltaMb: Number(((memAfter.rss - memBefore.rss) / 1024 ** 2).toFixed(2)),
      kbPerRoomHeap: Number(((memAfter.heapUsed - memBefore.heapUsed) / 50 / 1024).toFixed(2)),
    });
    for (const s of openSockets) s.close();

    // 4. DB Batch Write Throughput via internal yjs-updates endpoint (3 runs x 200 batches of 1 update)
    const throughputDoc = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ title: "DB Write Throughput Doc" }),
      })
    ).json()) as { id: string };
    const sampleBlob = makeUpdateSequence(1)[0]!.toString("base64");
    const secret = process.env.INTERNAL_API_SECRET ?? crypto.randomUUID();
    const writeRates: number[] = [];
    for (let run = 0; run < 3; run++) {
      const batches = 200;
      const t0 = performance.now();
      for (let b = 0; b < batches; b++) {
        await fetch(`${apiBaseUrl}/internal/v1/docs/${throughputDoc.id}/yjs-updates`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-internal-secret":
              process.env.INTERNAL_API_SECRET ?? "nexushub_dev_internal_secret_change_me",
          },
          body: JSON.stringify({
            workspaceId: wsId,
            updatesBase64: [sampleBlob],
            createdBy: reg.user.id,
          }),
        });
      }
      const sec = (performance.now() - t0) / 1000;
      writeRates.push(Number((batches / sec).toFixed(1)));
      void secret;
    }
    console.log({
      dbBatchesPerSecRuns: writeRates,
      medianBatchesPerSec: median(writeRates),
    });
  } finally {
    await Promise.allSettled([gw.close(), apiApp.close()]);
    await Promise.allSettled([apiRedis.quit(), gwRedis.quit(), gwRedisSub.quit()]);
    await pgEnv.stop();
    await redisEnv.stop();
  }
}

await main();
