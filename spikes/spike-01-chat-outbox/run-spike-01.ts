import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { WebSocket } from "ws";

const PG_URL = "postgres://spike:spike_password@127.0.0.1:15432/nexushub_spike";
const REDIS_URL = "redis://127.0.0.1:16379";
const API_URL = "http://127.0.0.1:13001";
const WORKSPACE_ID = "ws-spike-01";

const pool = new Pool({ connectionString: PG_URL });
const redis = new Redis(REDIS_URL);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function stats(values: number[]): { count: number; p50: number; p95: number; p99: number; max: number } {
  const s = [...values].sort((a, b) => a - b);
  return {
    count: s.length,
    p50: percentile(s, 50),
    p95: percentile(s, 95),
    p99: percentile(s, 99),
    max: s.length > 0 ? Number(s[s.length - 1].toFixed(2)) : 0,
  };
}

function spawnTs(script: string, env: Record<string, string>, waitText: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["--experimental-strip-types", script], {
      cwd: path.dirname(new URL(import.meta.url).pathname),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let resolved = false;
    const onData = (buf: Buffer) => {
      const text = buf.toString("utf8");
      if (!resolved && text.includes(waitText)) {
        resolved = true;
        resolve(child);
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      if (!resolved) reject(new Error(`${script} exited early (${code})`));
    });
  });
}

async function resetDbAndSeed(channelId: string, memberCount: number): Promise<void> {
  const schema = fs.readFileSync(
    path.join(path.dirname(new URL(import.meta.url).pathname), "schema.sql"),
    "utf8",
  );
  await pool.query(schema);
  await redis.flushall();
  await pool.query(`INSERT INTO channels (id, workspace_id, name) VALUES ($1, $2, $3)`, [
    channelId,
    WORKSPACE_ID,
    "general-spike",
  ]);
  await pool.query(`INSERT INTO channel_sequences (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)`, [
    channelId,
    WORKSPACE_ID,
  ]);
  if (memberCount > 0) {
    // Seed 5.000 thành viên kênh để kiểm chứng O(1) query
    await pool.query(
      `INSERT INTO channel_members (workspace_id, channel_id, user_id)
       SELECT $1, $2, 'user-' || g::text FROM generate_series(1, $3) AS g`,
      [WORKSPACE_ID, channelId, memberCount],
    );
  }
}

class SimClient {
  ws: WebSocket | null = null;
  receivedBySeq = new Map<number, { content: string; sentAtMs: number; receivedAtMs: number }>();
  duplicatePushCount = 0;
  ackWaiters = new Map<string, (ack: { seq: number; status: string }) => void>();
  catchingUp = false;
  lastReceivedSeq = 0;
  onRecovered?: () => void;
  private url: string;
  private channelId: string;

  constructor(url: string, channelId: string) {
    this.url = url;
    this.channelId = channelId;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "channel.subscribe", payload: { channelId: this.channelId } }));
      });
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (msg.type === "channel.subscribed") {
          await this.catchUp();
          resolve();
          return;
        }
        if (msg.type === "chat.ack") {
          const cid = String(msg.clientMessageId);
          const w = this.ackWaiters.get(cid);
          if (w) {
            this.ackWaiters.delete(cid);
            w({ seq: Number(msg.seq), status: String(msg.status) });
          }
          return;
        }
        if (msg.type === "chat.message") {
          const seq = Number(msg.seq);
          const now = Date.now();
          if (this.receivedBySeq.has(seq)) {
            this.duplicatePushCount++;
          } else {
            this.receivedBySeq.set(seq, {
              content: String(msg.content),
              sentAtMs: Number(msg.sentAtMs ?? now),
              receivedAtMs: now,
            });
            if (seq === this.lastReceivedSeq + 1) {
              this.advanceSeq();
            } else if (seq > this.lastReceivedSeq + 1) {
              await this.catchUp();
            }
          }
          return;
        }
        if (msg.type === "ws.heartbeat") {
          const channelSeqs = (msg.channelSeqs ?? {}) as Record<string, number>;
          const serverLast = channelSeqs[this.channelId] ?? 0;
          if (serverLast > this.lastReceivedSeq) {
            await this.catchUp();
            this.onRecovered?.();
          }
        }
      });
      ws.on("error", reject);
    });
  }

  private advanceSeq(): void {
    while (this.receivedBySeq.has(this.lastReceivedSeq + 1)) {
      this.lastReceivedSeq++;
    }
  }

  async catchUp(): Promise<void> {
    if (this.catchingUp) return;
    this.catchingUp = true;
    try {
      while (true) {
        const res = await fetch(`${API_URL}/channels/${this.channelId}/messages?after_seq=${this.lastReceivedSeq}&limit=200`);
        const data = (await res.json()) as {
          items: Array<{ seq: number; content: string }>;
        };
        if (data.items.length === 0) break;
        const now = Date.now();
        for (const item of data.items) {
          if (!this.receivedBySeq.has(item.seq)) {
            this.receivedBySeq.set(item.seq, {
              content: item.content,
              sentAtMs: now,
              receivedAtMs: now,
            });
          }
        }
        this.advanceSeq();
      }
    } finally {
      this.catchingUp = false;
    }
  }

  sendMessage(
    senderId: string,
    content: string,
    opts?: { clientMessageId?: string; mode?: "relay_only" | "api_fast_path"; killAfterCommit?: boolean },
  ): Promise<{ seq: number; status: string }> {
    const clientMessageId = opts?.clientMessageId ?? randomUUID();
    const sentAtMs = Date.now();
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WS not open"));
        return;
      }
      this.ackWaiters.set(clientMessageId, resolve);
      this.ws.send(
        JSON.stringify({
          type: "chat.send",
          payload: {
            workspaceId: WORKSPACE_ID,
            channelId: this.channelId,
            clientMessageId,
            senderId,
            content,
            mode: opts?.mode ?? "relay_only",
            killAfterCommit: opts?.killAfterCommit ?? false,
            sentAtMs,
          },
        }),
      );
    });
  }

  close(): void {
    this.ws?.close();
  }
}

async function verifyChannelIntegrity(channelId: string, expectedCount: number, clients: SimClient[]): Promise<{
  dbCount: number;
  dbContiguous: boolean;
  clientResults: Array<{ received: number; contiguous: boolean; dupPushSeen: number }>;
}> {
  const dbRows = await pool.query<{ seq: string }>(`SELECT seq FROM messages WHERE channel_id = $1 ORDER BY seq ASC`, [
    channelId,
  ]);
  const dbContiguous =
    dbRows.rows.length === expectedCount && dbRows.rows.every((r, idx) => Number(r.seq) === idx + 1);

  const clientResults = clients.map((c) => {
    let contiguous = c.receivedBySeq.size === expectedCount;
    if (contiguous) {
      for (let i = 1; i <= expectedCount; i++) {
        if (!c.receivedBySeq.has(i)) {
          contiguous = false;
          break;
        }
      }
    }
    return {
      received: c.receivedBySeq.size,
      contiguous,
      dupPushSeen: c.duplicatePushCount,
    };
  });

  return { dbCount: dbRows.rows.length, dbContiguous, clientResults };
}

async function runModeBenchmark(
  mode: "relay_only" | "api_fast_path",
  channelId: string,
): Promise<{ latency: ReturnType<typeof stats>; sqlQueriesPerMsg: number; relayPublishes: number; fastPublishes: number; integrityOk: boolean }> {
  await resetDbAndSeed(channelId, 5000);
  const api = await spawnTs("api.ts", { API_PORT: "13001" }, "[API] listening");
  const relay = await spawnTs("relay.ts", { RELAY_ID: "relay-1", RELAY_METRICS_PORT: "13101", RELAY_POLL_MS: "10" }, "started");
  const gw1 = await spawnTs("gateway.ts", { GW_ID: "gw-1", GW_PORT: "14001", HEARTBEAT_MS: "200" }, "listening");
  const gw2 = await spawnTs("gateway.ts", { GW_ID: "gw-2", GW_PORT: "14002", HEARTBEAT_MS: "200" }, "listening");

  try {
    const senders = [
      new SimClient("ws://127.0.0.1:14001/ws/chat", channelId),
      new SimClient("ws://127.0.0.1:14002/ws/chat", channelId),
      new SimClient("ws://127.0.0.1:14001/ws/chat", channelId),
      new SimClient("ws://127.0.0.1:14002/ws/chat", channelId),
    ];
    const receivers = [
      new SimClient("ws://127.0.0.1:14001/ws/chat", channelId),
      new SimClient("ws://127.0.0.1:14002/ws/chat", channelId),
    ];
    await Promise.all([...senders, ...receivers].map((c) => c.connect()));
    await fetch(`${API_URL}/internal/v1/metrics/reset`, { method: "POST" });
    await fetch("http://127.0.0.1:13101/metrics/reset", { method: "POST" });

    const total = 1000;
    const perSender = total / senders.length;
    await Promise.all(
      senders.map(async (s, sIdx) => {
        for (let i = 0; i < perSender; i++) {
          await s.sendMessage(`user-${sIdx + 1}`, `msg-${sIdx}-${i}`, { mode });
        }
      }),
    );

    // Wait up to 3s for all receivers to receive 1000 messages
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (receivers.every((r) => r.receivedBySeq.size >= total)) break;
      await sleep(20);
    }

    const metricsRes = (await (await fetch(`${API_URL}/internal/v1/metrics`)).json()) as {
      sqlQueryCount: number;
      pubsubFastPathPublishCount: number;
    };
    const relayRes = (await (await fetch("http://127.0.0.1:13101/metrics")).json()) as {
      publishedCount: number;
    };

    const latencies: number[] = [];
    for (const r of receivers) {
      for (const item of r.receivedBySeq.values()) {
        latencies.push(Math.max(0, item.receivedAtMs - item.sentAtMs));
      }
    }

    const integrity = await verifyChannelIntegrity(channelId, total, [...senders, ...receivers]);
    const integrityOk =
      integrity.dbContiguous && integrity.clientResults.every((x) => x.contiguous && x.received === total);

    [...senders, ...receivers].forEach((c) => c.close());
    return {
      latency: stats(latencies),
      sqlQueriesPerMsg: Number((metricsRes.sqlQueryCount / total).toFixed(2)),
      relayPublishes: relayRes.publishedCount,
      fastPublishes: metricsRes.pubsubFastPathPublishCount,
      integrityOk,
    };
  } finally {
    gw1.kill("SIGTERM");
    gw2.kill("SIGTERM");
    relay.kill("SIGTERM");
    api.kill("SIGTERM");
    await sleep(200);
  }
}

async function runScenarioB_KillGatewayAfterCommit(): Promise<void> {
  const channelId = "ch-spike-b";
  await resetDbAndSeed(channelId, 100);
  const api = await spawnTs("api.ts", { API_PORT: "13001" }, "[API] listening");
  const relay = await spawnTs("relay.ts", { RELAY_ID: "relay-1", RELAY_POLL_MS: "10" }, "started");
  let gw1 = await spawnTs("gateway.ts", { GW_ID: "gw-1", GW_PORT: "14001", HEARTBEAT_MS: "100" }, "listening");
  const gw2 = await spawnTs("gateway.ts", { GW_ID: "gw-2", GW_PORT: "14002", HEARTBEAT_MS: "100" }, "listening");

  const recoveryTimesMs: number[] = [];
  let idleHeartbeatCatchups = 0;
  const iterations = 20;

  try {
    // Receiver trên gw-2 luôn sống; một client khác trên gw-2 cố tình bỏ lỡ event bằng cách ngắt tạm hoặc test heartbeat idle!
    const receiverOnGw2 = new SimClient("ws://127.0.0.1:14002/ws/chat", channelId);
    await receiverOnGw2.connect();

    for (let i = 1; i <= iterations; i++) {
      const senderOnGw1 = new SimClient("ws://127.0.0.1:14001/ws/chat", channelId);
      await senderOnGw1.connect();

      const clientMsgId = randomUUID();
      const faultStart = Date.now();

      // Đợi gw-1 chết đúng lúc API vừa commit DB
      const exitPromise = new Promise<void>((resolve) => {
        gw1.once("exit", () => resolve());
      });

      // Bắn chat.send với cờ killAfterCommit=true (giả lập crash ngay sau khi API commit DB, trước khi trả ack)
      void senderOnGw1
        .sendMessage("sender-1", `fault-msg-${i}`, { clientMessageId: clientMsgId, killAfterCommit: true })
        .catch(() => {});

      await exitPromise;

      // Kiểm chứng:
      // 1) Receiver trên gw-2 vẫn nhận được tin qua Outbox Relay mặc dù gw-1 đã chết ngay sau commit!
      const deadlineR2 = Date.now() + 2000;
      while (Date.now() < deadlineR2 && receiverOnGw2.receivedBySeq.size < i) {
        await sleep(10);
      }

      // 2) Restart gw-1, sender reconnect và retry cùng clientMessageId -> nhận DUPLICATE ack không tạo tin mới
      gw1 = await spawnTs("gateway.ts", { GW_ID: "gw-1", GW_PORT: "14001", HEARTBEAT_MS: "100" }, "listening");
      const reconnectedSender = new SimClient("ws://127.0.0.1:14001/ws/chat", channelId);
      await reconnectedSender.connect();

      // Kiểm chứng heartbeat last_seq ở kênh im ắng: tạo 1 client đang mở nhưng giả lập bị lỡ tin trước đó (lastReceivedSeq = i - 1)
      const idleClient = new SimClient("ws://127.0.0.1:14002/ws/chat", channelId);
      await idleClient.connect();
      idleClient.receivedBySeq.delete(i);
      idleClient.lastReceivedSeq = i - 1;
      await new Promise<void>((resolve) => {
        idleClient.onRecovered = () => {
          idleHeartbeatCatchups++;
          resolve();
        };
        setTimeout(resolve, 1000);
      });
      idleClient.close();

      const retryAck = await reconnectedSender.sendMessage("sender-1", `fault-msg-${i}`, {
        clientMessageId: clientMsgId,
      });
      if (retryAck.status !== "DUPLICATE" || retryAck.seq !== i) {
        throw new Error(`Expected DUPLICATE seq=${i}, got ${JSON.stringify(retryAck)}`);
      }
      await reconnectedSender.catchUp();
      recoveryTimesMs.push(Date.now() - faultStart);
      reconnectedSender.close();
      senderOnGw1.close();
    }

    const integrity = await verifyChannelIntegrity(channelId, iterations, [receiverOnGw2]);
    receiverOnGw2.close();
    console.log(
      JSON.stringify(
        {
          scenario: "B_KILL_GATEWAY_AFTER_COMMIT",
          iterations,
          dbCount: integrity.dbCount,
          dbContiguous: integrity.dbContiguous,
          receiverOnGw2: integrity.clientResults[0],
          idleHeartbeatCatchups,
          recoveryMs: stats(recoveryTimesMs),
          pass: integrity.dbContiguous && integrity.clientResults[0].contiguous && idleHeartbeatCatchups === iterations,
        },
        null,
        2,
      ),
    );
  } finally {
    gw1.kill("SIGTERM");
    gw2.kill("SIGTERM");
    relay.kill("SIGTERM");
    api.kill("SIGTERM");
    await sleep(200);
  }
}

async function runScenarioC_DuplicateRetry100(): Promise<void> {
  const channelId = "ch-spike-c";
  await resetDbAndSeed(channelId, 10);
  const api = await spawnTs("api.ts", { API_PORT: "13001" }, "[API] listening");
  const relay = await spawnTs("relay.ts", { RELAY_ID: "relay-1", RELAY_METRICS_PORT: "13101", RELAY_POLL_MS: "10" }, "started");
  const gw1 = await spawnTs("gateway.ts", { GW_ID: "gw-1", GW_PORT: "14001", HEARTBEAT_MS: "200" }, "listening");

  try {
    const client = new SimClient("ws://127.0.0.1:14001/ws/chat", channelId);
    const receiver = new SimClient("ws://127.0.0.1:14001/ws/chat", channelId);
    await Promise.all([client.connect(), receiver.connect()]);

    const fixedId = randomUUID();
    const first = await client.sendMessage("u1", "idempotent-once", { clientMessageId: fixedId });
    let dupStatusCount = 0;
    for (let i = 0; i < 100; i++) {
      const ack = await client.sendMessage("u1", "idempotent-once", { clientMessageId: fixedId });
      if (ack.status === "DUPLICATE" && ack.seq === first.seq) dupStatusCount++;
    }
    await sleep(200);

    const outboxCount = await pool.query<{ c: string }>(`SELECT count(*)::text AS c FROM outbox_events WHERE channel_id = $1`, [
      channelId,
    ]);
    const relayRes = (await (await fetch("http://127.0.0.1:13101/metrics")).json()) as { publishedCount: number };
    const integrity = await verifyChannelIntegrity(channelId, 1, [receiver]);

    client.close();
    receiver.close();
    console.log(
      JSON.stringify(
        {
          scenario: "C_DUPLICATE_RETRY_100",
          retries: 100,
          dupStatusMatched: dupStatusCount,
          dbCount: integrity.dbCount,
          outboxCount: Number(outboxCount.rows[0].c),
          relayPublishedCount: relayRes.publishedCount,
          receiverCount: integrity.clientResults[0].received,
          receiverDupPushSeen: integrity.clientResults[0].dupPushSeen,
          pass:
            dupStatusCount === 100 &&
            integrity.dbCount === 1 &&
            Number(outboxCount.rows[0].c) === 1 &&
            relayRes.publishedCount === 1 &&
            integrity.clientResults[0].received === 1,
        },
        null,
        2,
      ),
    );
  } finally {
    gw1.kill("SIGTERM");
    relay.kill("SIGTERM");
    api.kill("SIGTERM");
    await sleep(200);
  }
}

async function runScenarioD_ParallelRelays(): Promise<void> {
  const channelId = "ch-spike-d";
  await resetDbAndSeed(channelId, 50);
  const api = await spawnTs("api.ts", { API_PORT: "13001" }, "[API] listening");
  const relays = await Promise.all([
    spawnTs("relay.ts", { RELAY_ID: "relay-1", RELAY_METRICS_PORT: "13101", RELAY_POLL_MS: "5" }, "started"),
    spawnTs("relay.ts", { RELAY_ID: "relay-2", RELAY_METRICS_PORT: "13102", RELAY_POLL_MS: "5" }, "started"),
    spawnTs("relay.ts", { RELAY_ID: "relay-3", RELAY_METRICS_PORT: "13103", RELAY_POLL_MS: "5" }, "started"),
  ]);
  const gw1 = await spawnTs("gateway.ts", { GW_ID: "gw-1", GW_PORT: "14001", HEARTBEAT_MS: "150" }, "listening");

  try {
    const sender = new SimClient("ws://127.0.0.1:14001/ws/chat", channelId);
    const receiver = new SimClient("ws://127.0.0.1:14001/ws/chat", channelId);
    await Promise.all([sender.connect(), receiver.connect()]);

    const iterations = 20;
    const batchSize = 25; // 20 x 25 = 500 messages burst across 3 parallel relays
    let outOfOrderPushCount = 0;

    for (let round = 0; round < iterations; round++) {
      await Promise.all(
        Array.from({ length: batchSize }, (_, k) =>
          sender.sendMessage("u1", `round-${round}-${k}`, { mode: "relay_only" }),
        ),
      );
      const target = (round + 1) * batchSize;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && receiver.receivedBySeq.size < target) {
        await sleep(10);
      }
      if (receiver.lastReceivedSeq < target) outOfOrderPushCount++;
    }

    const relayCounts = await Promise.all(
      [13101, 13102, 13103].map(async (p) => {
        const d = (await (await fetch(`http://127.0.0.1:${p}/metrics`)).json()) as {
          relayId: string;
          publishedCount: number;
        };
        return d;
      }),
    );

    const expectedTotal = iterations * batchSize;
    const integrity = await verifyChannelIntegrity(channelId, expectedTotal, [receiver]);
    sender.close();
    receiver.close();
    console.log(
      JSON.stringify(
        {
          scenario: "D_PARALLEL_RELAYS_3X",
          iterations,
          totalMessages: expectedTotal,
          relayCounts,
          totalRelayPublishes: relayCounts.reduce((a, b) => a + b.publishedCount, 0),
          outOfOrderRoundsObservedBeforeSettle: outOfOrderPushCount,
          dbCount: integrity.dbCount,
          receiverCount: integrity.clientResults[0].received,
          receiverContiguous: integrity.clientResults[0].contiguous,
          receiverDupPushSeen: integrity.clientResults[0].dupPushSeen,
          pass: integrity.dbContiguous && integrity.clientResults[0].contiguous && integrity.clientResults[0].dupPushSeen === 0,
        },
        null,
        2,
      ),
    );
  } finally {
    gw1.kill("SIGTERM");
    relays.forEach((r) => r.kill("SIGTERM"));
    api.kill("SIGTERM");
    await sleep(200);
  }
}

async function runScenarioE_HotChannel(): Promise<void> {
  const channelId = "ch-spike-e";
  await resetDbAndSeed(channelId, 5000);
  const api = await spawnTs("api.ts", { API_PORT: "13001" }, "[API] listening");
  const relay = await spawnTs("relay.ts", { RELAY_ID: "relay-1", RELAY_POLL_MS: "10" }, "started");
  const gw1 = await spawnTs("gateway.ts", { GW_ID: "gw-1", GW_PORT: "14001", HEARTBEAT_MS: "500" }, "listening");
  const gw2 = await spawnTs("gateway.ts", { GW_ID: "gw-2", GW_PORT: "14002", HEARTBEAT_MS: "500" }, "listening");

  try {
    const clientCount = 20;
    const msgsPerClient = 100; // 2.000 tin đồng thời vào 1 kênh duy nhất
    const total = clientCount * msgsPerClient;
    const clients = Array.from({ length: clientCount }, (_, idx) =>
      new SimClient(idx % 2 === 0 ? "ws://127.0.0.1:14001/ws/chat" : "ws://127.0.0.1:14002/ws/chat", channelId),
    );
    await Promise.all(clients.map((c) => c.connect()));
    await fetch(`${API_URL}/internal/v1/metrics/reset`, { method: "POST" });

    const ackLatencies: number[] = [];
    const t0 = Date.now();
    await Promise.all(
      clients.map(async (c, idx) => {
        for (let i = 0; i < msgsPerClient; i++) {
          const s = Date.now();
          await c.sendMessage(`hot-${idx}`, `hot-${idx}-${i}`, { mode: "relay_only" });
          ackLatencies.push(Date.now() - s);
        }
      }),
    );
    const elapsedSec = (Date.now() - t0) / 1000;

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && clients.some((c) => c.receivedBySeq.size < total)) {
      await sleep(25);
    }

    const metricsRes = (await (await fetch(`${API_URL}/internal/v1/metrics`)).json()) as { sqlQueryCount: number };
    const integrity = await verifyChannelIntegrity(channelId, total, [clients[0], clients[1]]);
    clients.forEach((c) => c.close());

    console.log(
      JSON.stringify(
        {
          scenario: "E_HOT_SINGLE_CHANNEL_5000_MEMBERS",
          concurrentSenders: clientCount,
          totalMessages: total,
          elapsedSec: Number(elapsedSec.toFixed(3)),
          throughputMsgPerSec: Number((total / elapsedSec).toFixed(1)),
          ackLatencyMs: stats(ackLatencies),
          sqlQueriesPerMsg: Number((metricsRes.sqlQueryCount / total).toFixed(2)),
          dbContiguous: integrity.dbContiguous,
          sampleReceiversContiguous: integrity.clientResults.every((r) => r.contiguous),
        },
        null,
        2,
      ),
    );
  } finally {
    gw1.kill("SIGTERM");
    gw2.kill("SIGTERM");
    relay.kill("SIGTERM");
    api.kill("SIGTERM");
    await sleep(200);
  }
}

async function main(): Promise<void> {
  console.log("=== SPIKE-01 START ===");
  const mode1 = await runModeBenchmark("relay_only", "ch-spike-a1");
  const mode2 = await runModeBenchmark("api_fast_path", "ch-spike-a2");
  console.log(
    JSON.stringify(
      {
        scenario: "A_AND_LATENCY_COMPARISON_1000_MSGS",
        mode1_outbox_relay_only: mode1,
        mode2_api_fast_path_plus_relay_safety_net: mode2,
      },
      null,
      2,
    ),
  );

  await runScenarioB_KillGatewayAfterCommit();
  await runScenarioC_DuplicateRetry100();
  await runScenarioD_ParallelRelays();
  await runScenarioE_HotChannel();
  console.log("=== SPIKE-01 END ===");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await redis.quit();
    await pool.end();
  });
