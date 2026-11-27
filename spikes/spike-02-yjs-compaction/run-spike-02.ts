import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { WebSocket } from "ws";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { Mark, getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";

const PG_URL = "postgres://spike:spike_password@127.0.0.1:15432/nexushub_spike";
const REDIS_URL = "redis://127.0.0.1:16379";
const API_URL = "http://127.0.0.1:13002";
const WORKSPACE_ID = "ws-spike-02";

const MSG_SYNC = 0;
const MSG_REVOKED = 99;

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

async function resetDb(docId: string, users: Array<{ id: string; role: string }>): Promise<void> {
  const schema = fs.readFileSync(
    path.join(path.dirname(new URL(import.meta.url).pathname), "schema.sql"),
    "utf8",
  );
  await pool.query(schema);
  await redis.flushall();
  await pool.query(`INSERT INTO documents (id, workspace_id) VALUES ($1, $2)`, [docId, WORKSPACE_ID]);
  for (const u of users) {
    await pool.query(
      `INSERT INTO doc_acls (workspace_id, document_id, user_id, role) VALUES ($1, $2, $3, $4)`,
      [WORKSPACE_ID, docId, u.id, u.role],
    );
  }
}

class YjsSimClient {
  ydoc = new Y.Doc();
  ws: WebSocket | null = null;
  synced = false;
  closeCode: number | null = null;
  revokedAtClientMs: number | null = null;
  revokedFromServerMs: number | null = null;
  private url: string;
  private updateHandler: (u: Uint8Array, origin: unknown) => void;

  constructor(url: string) {
    this.url = url;
    this.updateHandler = (update: Uint8Array, origin: unknown) => {
      if (origin === "remote" || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      this.ws.send(encoding.toUint8Array(enc));
    };
    this.ydoc.on("update", this.updateHandler);
  }

  connect(): Promise<void> {
    this.synced = false;
    this.closeCode = null;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.on("open", () => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeSyncStep1(enc, this.ydoc);
        ws.send(encoding.toUint8Array(enc));
      });
      ws.on("message", (raw: Buffer) => {
        const dec = decoding.createDecoder(new Uint8Array(raw));
        const msgType = decoding.readVarUint(dec);
        if (msgType === MSG_REVOKED) {
          const info = JSON.parse(decoding.readVarString(dec)) as { newRole: string; revokedAtMs: number };
          this.revokedAtClientMs = Date.now();
          this.revokedFromServerMs = info.revokedAtMs;
          return;
        }
        if (msgType !== MSG_SYNC) return;
        const replyEnc = encoding.createEncoder();
        encoding.writeVarUint(replyEnc, MSG_SYNC);
        const syncType = syncProtocol.readSyncMessage(dec, replyEnc, this.ydoc, "remote");
        if (encoding.length(replyEnc) > 1 && ws.readyState === WebSocket.OPEN) {
          ws.send(encoding.toUint8Array(replyEnc));
        }
        if (syncType === syncProtocol.messageYjsSyncStep2) {
          this.synced = true;
          resolve();
        }
      });
      ws.on("close", (code) => {
        this.closeCode = code;
        if (!this.synced) reject(new Error(`Closed before sync: ${code}`));
      });
      ws.on("error", reject);
    });
  }

  disconnect(): void {
    this.ws?.close();
    this.ws = null;
  }

  getText(): string {
    return this.ydoc.getText("content").toString();
  }

  insertToken(pos: number, text: string): void {
    this.ydoc.getText("content").insert(pos, text);
  }
}

async function fetchDbStateText(docId: string): Promise<{ text: string; snapshotVersion: number; tailCount: number }> {
  const res = await fetch(`${API_URL}/internal/v1/docs/${docId}/state?workspaceId=${WORKSPACE_ID}`);
  const data = (await res.json()) as { stateBase64: string; snapshotVersion: number; tailCount: number };
  const doc = new Y.Doc();
  const buf = new Uint8Array(Buffer.from(data.stateBase64, "base64"));
  if (buf.length > 0) Y.applyUpdate(doc, buf);
  return {
    text: doc.getText("content").toString(),
    snapshotVersion: data.snapshotVersion,
    tailCount: data.tailCount,
  };
}

async function runScenarioA_5Clients2Gateways(): Promise<void> {
  const iterations = 20;
  let passed = 0;

  for (let iter = 1; iter <= iterations; iter++) {
    const docId = `doc-a-${iter}`;
    await resetDb(
      docId,
      [1, 2, 3, 4, 5].map((n) => ({ id: `u${n}`, role: "EDITOR" })),
    );
    const api = await spawnTs("api-docs.ts", { DOC_API_PORT: "13002" }, "[DOC-API] listening");
    const gw1 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-1", GW_PORT: "14101", DEBOUNCE_MS: "150" }, "listening");
    const gw2 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-2", GW_PORT: "14102", DEBOUNCE_MS: "150" }, "listening");

    try {
      const clients = [
        new YjsSimClient(`ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u1`),
        new YjsSimClient(`ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u2`),
        new YjsSimClient(`ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u3`),
        new YjsSimClient(`ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u4`),
        new YjsSimClient(`ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u5`),
      ];
      await Promise.all(clients.map((c) => c.connect()));

      await Promise.all(
        clients.map(async (c, idx) => {
          for (let step = 0; step < 10; step++) {
            c.insertToken(c.getText().length, `[u${idx + 1}:${step}]`);
            await sleep(5);
          }
        }),
      );

      await sleep(450); // Chờ sync + debounce flush DB
      const texts = clients.map((c) => c.getText());
      const dbState = await fetchDbStateText(docId);
      const allEqual = texts.every((t) => t === texts[0] && t === dbState.text && t.length > 0);
      if (allEqual) passed++;
      clients.forEach((c) => c.disconnect());
    } finally {
      gw1.kill("SIGTERM");
      gw2.kill("SIGTERM");
      api.kill("SIGTERM");
      await sleep(150);
    }
  }

  console.log(JSON.stringify({ scenario: "A_5_CLIENTS_2_GATEWAYS", iterations, passed, pass: passed === iterations }, null, 2));
}

async function runScenarioB_OfflineMerge(): Promise<void> {
  const iterations = 20;
  let passed = 0;
  let offlineResyncedCount = 0;

  for (let iter = 1; iter <= iterations; iter++) {
    const docId = `doc-b-${iter}`;
    await resetDb(
      docId,
      [1, 2, 3, 4, 5].map((n) => ({ id: `u${n}`, role: "EDITOR" })),
    );
    const api = await spawnTs("api-docs.ts", { DOC_API_PORT: "13002" }, "[DOC-API] listening");
    const gw1 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-1", GW_PORT: "14101", DEBOUNCE_MS: "100" }, "listening");
    const gw2 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-2", GW_PORT: "14102", DEBOUNCE_MS: "100" }, "listening");

    try {
      const online = [
        new YjsSimClient(`ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u1`),
        new YjsSimClient(`ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u2`),
        new YjsSimClient(`ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u3`),
        new YjsSimClient(`ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u4`),
      ];
      const offlineClient = new YjsSimClient(
        `ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u5`,
      );
      await Promise.all([...online, offlineClient].map((c) => c.connect()));

      online[0].insertToken(0, "BASE:");
      await sleep(150);

      // Client thứ 5 mất mạng (disconnect), sửa cục bộ 20 thao tác trong khi 4 client kia vẫn sửa
      offlineClient.disconnect();
      for (let k = 0; k < 20; k++) {
        offlineClient.insertToken(offlineClient.getText().length, `{OFF:${k}}`);
      }
      for (const [idx, c] of online.entries()) {
        for (let k = 0; k < 5; k++) {
          c.insertToken(c.getText().length, `{ON${idx}:${k}}`);
        }
      }
      await sleep(150);

      // Online lại -> SyncStep1/2 tự động đẩy offline updates lên server
      await offlineClient.connect();
      await sleep(350);

      const allClients = [...online, offlineClient];
      const texts = allClients.map((c) => c.getText());
      const dbState = await fetchDbStateText(docId);
      const hasOfflineContentInOnline = online[0].getText().includes("{OFF:19}");
      if (hasOfflineContentInOnline) offlineResyncedCount++;
      if (texts.every((t) => t === texts[0] && t === dbState.text) && hasOfflineContentInOnline) {
        passed++;
      }
      allClients.forEach((c) => c.disconnect());
    } finally {
      gw1.kill("SIGTERM");
      gw2.kill("SIGTERM");
      api.kill("SIGTERM");
      await sleep(150);
    }
  }

  console.log(
    JSON.stringify(
      { scenario: "B_OFFLINE_CLIENT_MERGE", iterations, passed, offlineResyncedCount, pass: passed === iterations },
      null,
      2,
    ),
  );
}

async function runScenarioC_ContinuousCompaction(): Promise<void> {
  const iterations = 20;
  let passed = 0;
  let totalCompactions = 0;

  for (let iter = 1; iter <= iterations; iter++) {
    const docId = `doc-c-${iter}`;
    await resetDb(
      docId,
      [1, 2].map((n) => ({ id: `u${n}`, role: "EDITOR" })),
    );
    const api = await spawnTs("api-docs.ts", { DOC_API_PORT: "13002" }, "[DOC-API] listening");
    const compactor = await spawnTs(
      "compactor.ts",
      { COMPACT_INTERVAL_MS: "200", COMPACT_METRICS_PORT: "13102" },
      "[COMPACTOR] started",
    );
    const gw1 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-1", GW_PORT: "14101", DEBOUNCE_MS: "50" }, "listening");
    const gw2 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-2", GW_PORT: "14102", DEBOUNCE_MS: "50" }, "listening");

    try {
      const c1 = new YjsSimClient(`ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u1`);
      const c2 = new YjsSimClient(`ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u2`);
      await Promise.all([c1.connect(), c2.connect()]);

      // Ghi liên tục trong ~700ms để Compactor (200ms) chạy đan xen nhiều lần
      for (let step = 0; step < 30; step++) {
        c1.insertToken(c1.getText().length, `A${step};`);
        c2.insertToken(c2.getText().length, `B${step};`);
        await sleep(22);
      }
      await sleep(450);

      const m = (await (await fetch("http://127.0.0.1:13102/metrics")).json()) as {
        compactionCount: number;
      };
      totalCompactions += m.compactionCount;

      const dbState = await fetchDbStateText(docId);
      if (c1.getText() === c2.getText() && dbState.text === c1.getText() && dbState.snapshotVersion >= 1) {
        passed++;
      }
      c1.disconnect();
      c2.disconnect();
    } finally {
      gw1.kill("SIGTERM");
      gw2.kill("SIGTERM");
      compactor.kill("SIGTERM");
      api.kill("SIGTERM");
      await sleep(150);
    }
  }

  console.log(
    JSON.stringify(
      {
        scenario: "C_CONTINUOUS_COMPACTION_200MS",
        iterations,
        passed,
        totalCompactionsObserved: totalCompactions,
        pass: passed === iterations && totalCompactions >= iterations,
      },
      null,
      2,
    ),
  );
}

async function runScenarioD_KillGatewayMidDebounceBuffer(): Promise<void> {
  const docId = "doc-d-buffer-loss";
  await resetDb(docId, [
    { id: "u1", role: "EDITOR" },
    { id: "u2", role: "EDITOR" },
  ]);
  const api = await spawnTs("api-docs.ts", { DOC_API_PORT: "13002" }, "[DOC-API] listening");
  let gw1 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-1", GW_PORT: "14101", DEBOUNCE_MS: "400" }, "listening");
  const gw2 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-2", GW_PORT: "14102", DEBOUNCE_MS: "400" }, "listening");

  try {
    const c1 = new YjsSimClient(`ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u1`);
    await c1.connect();

    // Ghi 1 batch và chờ flush xong (mốc an toàn trên DB)
    c1.insertToken(0, "SAFE_BEFORE_CRASH|");
    await sleep(550);

    // Ghi tiếp 5 thao tác nằm trong cửa sổ debounce 400ms rồi SIGKILL gw-1 NGAY LẬP TỨC!
    const crashWindowStart = Date.now();
    for (let k = 1; k <= 5; k++) {
      c1.insertToken(c1.getText().length, `BUFFERED_${k}|`);
    }
    await sleep(40); // đủ để frame tới gw-1 nhưng CHƯA hết 400ms debounce
    const bufferedWindowMs = Date.now() - crashWindowStart;
    gw1.kill("SIGKILL");
    await sleep(100);

    // Đo trạng thái DB ngay sau khi gw-1 chết -> kiểm chứng mất trên server!
    const dbRightAfterKill = await fetchDbStateText(docId);
    const lostOnServerCount = 5 - (dbRightAfterKill.text.match(/BUFFERED_/g)?.length ?? 0);

    // Kiểm chứng khả năng tự bù nếu client sống lại kết nối sang gw-2
    const c1ViaGw2 = new YjsSimClient(`ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u1`);
    // Giữ nguyên ydoc của c1 trên client (giả lập IndexedDB local còn giữ)
    c1ViaGw2.ydoc = c1.ydoc;
    // Re-attach update handler bằng cách sync qua SyncStep1/2
    const enc = encoding.createEncoder();
    const ws = new WebSocket(`ws://127.0.0.1:14102/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u1`);
    await new Promise<void>((resolve) => {
      ws.on("open", () => {
        encoding.writeVarUint(enc, MSG_SYNC);
        syncProtocol.writeSyncStep1(enc, c1.ydoc);
        ws.send(encoding.toUint8Array(enc));
      });
      ws.on("message", (raw: Buffer) => {
        const dec = decoding.createDecoder(new Uint8Array(raw));
        const t = decoding.readVarUint(dec);
        if (t !== MSG_SYNC) return;
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, MSG_SYNC);
        const st = syncProtocol.readSyncMessage(dec, reply, c1.ydoc, "remote");
        if (encoding.length(reply) > 1) ws.send(encoding.toUint8Array(reply));
        if (st === syncProtocol.messageYjsSyncStep1) {
          // Server cũng gửi SyncStep1, trả SyncStep2 mang toàn bộ BUFFERED_1..5 lên gw-2!
        }
        setTimeout(resolve, 150);
      });
    });
    await sleep(550); // chờ gw-2 flush debounce
    const dbAfterClientResync = await fetchDbStateText(docId);
    ws.close();

    console.log(
      JSON.stringify(
        {
          scenario: "D_KILL_GATEWAY_MID_400MS_BUFFER",
          debounceWindowMs: 400,
          elapsedBeforeKillMs: bufferedWindowMs,
          dbTextRightAfterKill: dbRightAfterKill.text,
          lostOnServerIfClientAlsoClosed: lostOnServerCount,
          dbTextAfterAliveClientResyncViaGw2: dbAfterClientResync.text,
          recoveredByClientSync: dbAfterClientResync.text.includes("BUFFERED_5|"),
        },
        null,
        2,
      ),
    );
  } finally {
    try {
      gw1.kill("SIGTERM");
    } catch {
      // already killed
    }
    gw2.kill("SIGTERM");
    api.kill("SIGTERM");
    await sleep(150);
  }
}

async function runScenarioE_RoleRevoke(): Promise<void> {
  const iterations = 20;
  const revokeLatencies: number[] = [];
  let rejectedWrites = 0;

  const docId = "doc-e-revoke";
  await resetDb(docId, [{ id: "u1", role: "EDITOR" }]);
  const api = await spawnTs("api-docs.ts", { DOC_API_PORT: "13002" }, "[DOC-API] listening");
  const gw1 = await spawnTs("yjs-gateway.ts", { GW_ID: "yjs-gw-1", GW_PORT: "14101", DEBOUNCE_MS: "100" }, "listening");

  try {
    for (let i = 1; i <= iterations; i++) {
      await fetch(`${API_URL}/internal/v1/docs/${docId}/acl`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: WORKSPACE_ID, userId: "u1", role: "EDITOR" }),
      });

      const client = new YjsSimClient(
        `ws://127.0.0.1:14101/ws/docs/${docId}?workspaceId=${WORKSPACE_ID}&userId=u1`,
      );
      await client.connect();
      client.insertToken(0, `ok-${i}|`);
      await sleep(30);

      // Hạ quyền EDITOR -> VIEWER trong lúc đang kết nối
      await fetch(`${API_URL}/internal/v1/docs/${docId}/acl`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceId: WORKSPACE_ID, userId: "u1", role: "VIEWER" }),
      });

      const deadline = Date.now() + 1000;
      while (Date.now() < deadline && client.revokedAtClientMs === null) {
        await sleep(5);
      }
      if (client.revokedAtClientMs !== null && client.revokedFromServerMs !== null) {
        revokeLatencies.push(Math.max(0, client.revokedAtClientMs - client.revokedFromServerMs));
      }

      // Thử gửi update sau khi bị hạ quyền -> kỳ vọng bị đóng 4003 FORBIDDEN_WRITE
      client.insertToken(0, `FORBIDDEN_${i}|`);
      const closeDeadline = Date.now() + 500;
      while (Date.now() < closeDeadline && client.closeCode === null) {
        await sleep(5);
      }
      if (client.closeCode === 4003) rejectedWrites++;
      client.disconnect();
    }

    await sleep(200);
    const dbState = await fetchDbStateText(docId);
    const leakedForbidden = dbState.text.includes("FORBIDDEN_");

    console.log(
      JSON.stringify(
        {
          scenario: "E_REVOKE_EDITOR_TO_VIEWER",
          iterations,
          rejectedWith4003: rejectedWrites,
          leakedForbiddenToDb: leakedForbidden,
          revokePushLatencyMs: stats(revokeLatencies),
          pass: rejectedWrites === iterations && !leakedForbidden,
        },
        null,
        2,
      ),
    );
  } finally {
    gw1.kill("SIGTERM");
    api.kill("SIGTERM");
    await sleep(150);
  }
}

function runScenarioF_TipTapMitCommentMark(): void {
  const CommentThreadMark = Mark.create({
    name: "commentThread",
    inclusive: false,
    addAttributes() {
      return {
        threadId: { default: null },
        resolved: { default: false },
      };
    },
    parseHTML() {
      return [{ tag: "span[data-comment-thread]" }];
    },
    renderHTML({ HTMLAttributes }) {
      return ["span", { "data-comment-thread": HTMLAttributes.threadId, ...HTMLAttributes }, 0];
    },
  });

  const ydoc = new Y.Doc();
  const schema = getSchema([
    StarterKit.configure({ history: false }),
    Collaboration.configure({ document: ydoc }),
    CommentThreadMark,
  ]);

  const docNode = schema.nodeFromJSON({
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Hello " },
          {
            type: "text",
            text: "commented text",
            marks: [{ type: "commentThread", attrs: { threadId: "t-42", resolved: false } }],
          },
        ],
      },
    ],
  });

  const valid = docNode.check() === undefined;
  const pkgs = ["@tiptap/core", "@tiptap/starter-kit", "@tiptap/extension-collaboration", "@tiptap/pm", "yjs"];
  const packageLicenses = pkgs.map((name) => {
    const pkgPath = path.join(path.dirname(new URL(import.meta.url).pathname), "node_modules", name, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { name: string; version: string; license: string };
    return { name: pkg.name, version: pkg.version, license: pkg.license };
  });

  console.log(
    JSON.stringify(
      {
        scenario: "F_TIPTAP_MIT_CUSTOM_COMMENT_MARK",
        schemaValid: valid,
        serializedJson: docNode.toJSON(),
        packageLicenses,
        pass: valid && packageLicenses.every((p) => p.license === "MIT"),
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  console.log("=== SPIKE-02 START ===");
  await runScenarioA_5Clients2Gateways();
  await runScenarioB_OfflineMerge();
  await runScenarioC_ContinuousCompaction();
  await runScenarioD_KillGatewayMidDebounceBuffer();
  await runScenarioE_RoleRevoke();
  runScenarioF_TipTapMitCommentMark();
  console.log("=== SPIKE-02 END ===");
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
