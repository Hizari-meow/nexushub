import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import * as Y from "yjs";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiApp } from "@nexushub/api";
import {
  createGatewayServer,
  DOC_MSG_ACK,
  DOC_MSG_AWARENESS,
  DOC_MSG_CTRL,
  DOC_MSG_SYNC,
  WsClient,
} from "@nexushub/gateway";
import { createLogger, createServiceMetrics } from "@nexushub/observability";
import { MAX_YJS_FRAME_BYTES, type DocRole } from "@nexushub/shared";
import {
  compactAllPendingDocs,
  compactDocumentUpdates,
  inspectDocCompactionLag,
} from "@nexushub/worker";
import {
  startPostgresTestEnv,
  startRedisTestContainer,
  type PostgresTestEnv,
} from "./helpers/containers.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getOrCreateParagraphText(ydoc: Y.Doc): Y.XmlText {
  const frag = ydoc.getXmlFragment("default");
  if (frag.length === 0) {
    const p = new Y.XmlElement("paragraph");
    const txt = new Y.XmlText();
    p.insert(0, [txt]);
    frag.insert(0, [p]);
    return txt;
  }
  const first = frag.get(0);
  if (first instanceof Y.XmlElement && first.length > 0) {
    const child = first.get(0);
    if (child instanceof Y.XmlText) return child;
  }
  const p = new Y.XmlElement("paragraph");
  const txt = new Y.XmlText();
  p.insert(0, [txt]);
  frag.insert(0, [p]);
  return txt;
}

function readDocText(ydoc: Y.Doc): string {
  const frag = ydoc.getXmlFragment("default");
  const walk = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText | Y.XmlHook): string => {
    if (node instanceof Y.XmlHook) return "";
    if (node instanceof Y.XmlText) return String(node.toString());
    return node.toArray().map(walk).join("");
  };
  return walk(frag);
}

interface CtrlEvent {
  kind: string;
  docId?: string;
  role?: DocRole;
  newRole?: DocRole;
  code?: string;
  revokedAtMs?: number;
  receivedAtMs: number;
}

interface YjsTestPeer {
  ydoc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  ws: WsClient | null;
  role: DocRole;
  ctrlEvents: CtrlEvent[];
  lastAckClock: number;
  localClockTarget: number;
  closeCodes: Array<{ code: number; reason: string }>;
  isOnline: boolean;
  setEditableLocal: (editable: boolean) => void;
  insertText: (offset: number, text: string) => void;
  deleteText: (offset: number, len: number) => void;
  connect: () => Promise<void>;
  disconnect: (code?: number, reason?: string) => Promise<void>;
  waitForTextIncludes: (needle: string, timeoutMs?: number) => Promise<void>;
  waitForCtrl: (predicate: (c: CtrlEvent) => boolean, timeoutMs?: number) => Promise<CtrlEvent>;
  waitForAck: (timeoutMs?: number) => Promise<void>;
  waitForClose: (timeoutMs?: number) => Promise<{ code: number; reason: string }>;
}

async function createYjsTestPeer(opts: {
  apiBaseUrl: string;
  gwUrl: string;
  allowedOrigin: string;
  docId: string;
  jwt: string;
  autoConnect?: boolean;
}): Promise<YjsTestPeer> {
  const ydoc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(ydoc);
  let ws: WsClient | null = null;
  let role: DocRole = "VIEWER";
  let editableLocal = true;
  let localClockTarget = 0;
  let lastAckClock = 0;
  let isOnline = false;
  const ctrlEvents: CtrlEvent[] = [];
  const closeCodes: Array<{ code: number; reason: string }> = [];
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const w of waiters) w();
  };

  ydoc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin === "remote") return;
    const sv = Y.decodeStateVector(Y.encodeStateVector(ydoc));
    localClockTarget = sv.get(ydoc.clientID) ?? localClockTarget;
    if (isOnline && ws && ws.readyState === WsClient.OPEN && editableLocal) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, DOC_MSG_SYNC);
      syncProtocol.writeUpdate(enc, update);
      ws.send(encoding.toUint8Array(enc));
    }
    notify();
  });

  async function connect(): Promise<void> {
    if (ws && ws.readyState === WsClient.OPEN) return;
    const tkRes = await fetch(`${opts.apiBaseUrl}/api/v1/ws-ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.jwt}` },
    });
    if (!tkRes.ok) {
      throw new Error(`Failed ws-ticket: ${tkRes.status}`);
    }
    const { ticket } = (await tkRes.json()) as { ticket: string };
    const socket = new WsClient(
      `${opts.gwUrl}/ws/docs/${encodeURIComponent(opts.docId)}?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Origin: opts.allowedOrigin } },
    );
    ws = socket;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (!settled) {
          settled = true;
          fn();
        }
      };

      socket.on("error", (err) => done(() => reject(err)));
      socket.on("close", (code, reasonBuf) => {
        const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString("utf8") : String(reasonBuf);
        isOnline = false;
        closeCodes.push({ code, reason });
        if (ws === socket) ws = null;
        notify();
        done(() => reject(new Error(`WS closed before ready: ${code} ${reason}`)));
      });
      socket.on("message", (raw) => {
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw as ArrayBuffer);
        const dec = decoding.createDecoder(new Uint8Array(buf));
        const msgType = decoding.readVarUint(dec);

        if (msgType === DOC_MSG_SYNC) {
          const replyEnc = encoding.createEncoder();
          encoding.writeVarUint(replyEnc, DOC_MSG_SYNC);
          syncProtocol.readSyncMessage(dec, replyEnc, ydoc, "remote");
          if (
            editableLocal &&
            encoding.length(replyEnc) > 1 &&
            socket.readyState === WsClient.OPEN
          ) {
            socket.send(encoding.toUint8Array(replyEnc));
          }
          notify();
          return;
        }

        if (msgType === DOC_MSG_AWARENESS) {
          const update = decoding.readVarUint8Array(dec);
          awarenessProtocol.applyAwarenessUpdate(awareness, update, "remote");
          notify();
          return;
        }

        if (msgType === DOC_MSG_ACK) {
          const serverSv = Y.decodeStateVector(decoding.readVarUint8Array(dec));
          lastAckClock = serverSv.get(ydoc.clientID) ?? lastAckClock;
          notify();
          return;
        }

        if (msgType === DOC_MSG_CTRL) {
          const parsed = JSON.parse(decoding.readVarString(dec)) as Omit<CtrlEvent, "receivedAtMs">;
          const evt: CtrlEvent = { ...parsed, receivedAtMs: Date.now() };
          ctrlEvents.push(evt);
          if (evt.kind === "DOC_READY" && evt.role) {
            role = evt.role;
            isOnline = true;
            const enc = encoding.createEncoder();
            encoding.writeVarUint(enc, DOC_MSG_SYNC);
            syncProtocol.writeSyncStep1(enc, ydoc);
            socket.send(encoding.toUint8Array(enc));
            done(resolve);
          } else if (evt.kind === "DOC_ROLE_CHANGED" && evt.newRole) {
            role = evt.newRole;
          } else if (evt.kind === "DOC_ACCESS_REVOKED") {
            role = "NONE";
          }
          notify();
        }
      });
    });
  }

  const disconnect = async (code = 1000, reason = "TEST_DISCONNECT"): Promise<void> => {
    isOnline = false;
    const sock = ws;
    if (!sock) return;
    await new Promise<void>((resolve) => {
      if (sock.readyState === WsClient.CLOSED) {
        resolve();
        return;
      }
      sock.once("close", () => resolve());
      sock.close(code, reason);
    });
    ws = null;
  };

  const waitUntil = (check: () => boolean, label: string, timeoutMs = 8000): Promise<void> =>
    new Promise((resolve, reject) => {
      if (check()) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`Timeout waiting for ${label} after ${timeoutMs}ms`));
      }, timeoutMs);
      waiters.push(() => {
        if (check()) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

  const peer: YjsTestPeer = {
    ydoc,
    awareness,
    get ws() {
      return ws;
    },
    get role() {
      return role;
    },
    ctrlEvents,
    get lastAckClock() {
      return lastAckClock;
    },
    get localClockTarget() {
      return localClockTarget;
    },
    closeCodes,
    get isOnline() {
      return isOnline;
    },
    setEditableLocal: (v: boolean) => {
      editableLocal = v;
    },
    insertText: (offset: number, text: string) => {
      ydoc.transact(() => {
        const txt = getOrCreateParagraphText(ydoc);
        const safeOffset = Math.max(0, Math.min(offset, txt.length));
        txt.insert(safeOffset, text);
      }, "local");
    },
    deleteText: (offset: number, len: number) => {
      ydoc.transact(() => {
        const txt = getOrCreateParagraphText(ydoc);
        if (txt.length === 0) return;
        const safeOffset = Math.max(0, Math.min(offset, txt.length - 1));
        const safeLen = Math.max(0, Math.min(len, txt.length - safeOffset));
        if (safeLen > 0) txt.delete(safeOffset, safeLen);
      }, "local");
    },
    connect,
    disconnect,
    waitForTextIncludes: (needle: string, timeoutMs = 8000) =>
      waitUntil(
        () => readDocText(ydoc).includes(needle),
        `text includes "${needle}" (cur="${readDocText(ydoc).slice(0, 80)}")`,
        timeoutMs,
      ),
    waitForCtrl: async (predicate, timeoutMs = 5000) => {
      await waitUntil(() => ctrlEvents.some(predicate), "ctrl event", timeoutMs);
      return ctrlEvents.find(predicate)!;
    },
    waitForAck: (timeoutMs = 5000) =>
      waitUntil(() => lastAckClock >= localClockTarget, "DOC_MSG_ACK", timeoutMs),
    waitForClose: async (timeoutMs = 5000) => {
      const startLen = closeCodes.length;
      await waitUntil(() => closeCodes.length > startLen, "WS close", timeoutMs);
      return closeCodes[closeCodes.length - 1]!;
    },
  };

  if (opts.autoConnect !== false) {
    await connect();
  }
  return peer;
}

async function waitForCondition(
  fn: () => Promise<boolean> | boolean,
  timeoutMs = 8000,
  stepMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

describe("GD4a Collaborative Docs — Spike 02, Multi-GW Yjs, Compaction, ACL & Fuzz Tests", () => {
  let pgEnv: PostgresTestEnv;
  let redisEnv: Awaited<ReturnType<typeof startRedisTestContainer>>;
  let apiRedis: Redis;
  let gw1Redis: Redis;
  let gw1RedisSub: Redis;
  let gw2Redis: Redis;
  let gw2RedisSub: Redis;
  let apiApp: INestApplication;
  let apiBaseUrl: string;
  let gw1: ReturnType<typeof createGatewayServer>;
  let gw2: ReturnType<typeof createGatewayServer>;
  let gw1Url: string;
  let gw2Url: string;
  let apiAppPool: Pool;
  const allowedOrigin = "http://127.0.0.1:3005";

  let wsId: string;
  let ownerJwt: string;

  async function registerAndJoin(
    email: string,
    displayName: string,
    role: "MEMBER" | "GUEST" = "MEMBER",
    docIds: string[] = [],
  ): Promise<{ userId: string; jwt: string }> {
    const reg = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email,
          password: "collab doc strong passphrase",
          displayName,
        }),
      })
    ).json()) as { accessToken: string; user: { id: string } };

    const inv = (await (
      await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify(
          role === "GUEST"
            ? { role: "GUEST", scopedResourceGrants: { channelIds: [], docIds } }
            : { role },
        ),
      })
    ).json()) as { token: string };

    await fetch(`${apiBaseUrl}/api/v1/invites/accept`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${reg.accessToken}` },
      body: JSON.stringify({ token: inv.token }),
    });

    const sel = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/select-workspace`, {
        method: "POST",
        headers: { "content-type": "application/json", Authorization: `Bearer ${reg.accessToken}` },
        body: JSON.stringify({ workspaceId: wsId }),
      })
    ).json()) as { accessToken: string };

    return { userId: reg.user.id, jwt: sel.accessToken };
  }

  async function createDoc(
    title: string,
    aclMode: "WORKSPACE" | "RESTRICTED" = "WORKSPACE",
    defaultRole: "EDITOR" | "COMMENTER" | "VIEWER" = "EDITOR",
  ): Promise<string> {
    const res = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ title, aclMode, defaultRole }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string };
    return body.id;
  }

  async function getDocTextFromDb(docId: string, jwt = ownerJwt): Promise<string> {
    const res = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { stateBase64: string };
    const yd = new Y.Doc();
    const bytes = new Uint8Array(Buffer.from(body.stateBase64, "base64"));
    if (bytes.byteLength > 2) Y.applyUpdate(yd, bytes);
    return readDocText(yd);
  }

  beforeAll(async () => {
    process.env.YJS_RATE_LIMIT_MAX = "500";
    [pgEnv, redisEnv] = await Promise.all([startPostgresTestEnv(), startRedisTestContainer()]);
    const pgHost = pgEnv.container.getHost();
    const pgPort = pgEnv.container.getPort();
    const pgDb = pgEnv.container.getDatabase();

    apiAppPool = new Pool({
      connectionString: `postgres://app_rls_user:app_rls_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 20,
    });
    const apiAuthPool = new Pool({
      connectionString: `postgres://auth_lookup_user:auth_lookup_dev_pass@${pgHost}:${pgPort}/${pgDb}`,
      max: 10,
    });

    const redisOpts = { host: redisEnv.host, port: redisEnv.port };
    apiRedis = new Redis(redisOpts);
    gw1Redis = new Redis(redisOpts);
    gw1RedisSub = new Redis(redisOpts);
    gw2Redis = new Redis(redisOpts);
    gw2RedisSub = new Redis(redisOpts);

    apiApp = await createApiApp({
      authPool: apiAuthPool,
      appPool: apiAppPool,
      redis: apiRedis,
      allowedOrigins: [allowedOrigin],
    });
    await apiApp.listen(0, "127.0.0.1");
    apiBaseUrl = `http://127.0.0.1:${(apiApp.getHttpServer().address() as AddressInfo).port}`;

    gw1 = createGatewayServer({
      gwId: "gw-test-1",
      redis: gw1Redis,
      redisSub: gw1RedisSub,
      metrics: createServiceMetrics("test-gd4a-gw1"),
      logger: createLogger("test-gd4a-gw1"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      yjsDebounceMs: 120,
    });
    gw2 = createGatewayServer({
      gwId: "gw-test-2",
      redis: gw2Redis,
      redisSub: gw2RedisSub,
      metrics: createServiceMetrics("test-gd4a-gw2"),
      logger: createLogger("test-gd4a-gw2"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      yjsDebounceMs: 120,
    });
    await Promise.all([
      new Promise<void>((r) => gw1.server.listen(0, "127.0.0.1", r)),
      new Promise<void>((r) => gw2.server.listen(0, "127.0.0.1", r)),
    ]);
    gw1Url = `ws://127.0.0.1:${(gw1.server.address() as AddressInfo).port}`;
    gw2Url = `ws://127.0.0.1:${(gw2.server.address() as AddressInfo).port}`;

    const regOwner = (await (
      await fetch(`${apiBaseUrl}/api/v1/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "gd4a-owner@acme.local",
          password: "gd4a owner super secret",
          displayName: "Doc Owner",
        }),
      })
    ).json()) as { accessToken: string };

    const wsCreateRes = await fetch(`${apiBaseUrl}/api/v1/workspaces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${regOwner.accessToken}`,
      },
      body: JSON.stringify({ name: "GD4a Collab Docs WS" }),
    });
    expect(wsCreateRes.status).toBe(201);
    const wsRes = (await wsCreateRes.json()) as {
      workspace: { id: string };
      accessToken: string;
    };
    wsId = wsRes.workspace.id;
    ownerJwt = wsRes.accessToken;
  });

  afterAll(async () => {
    await Promise.allSettled([gw1?.close(), gw2?.close(), apiApp?.close()]);
    await Promise.allSettled([
      apiRedis?.quit(),
      gw1Redis?.quit(),
      gw1RedisSub?.quit(),
      gw2Redis?.quit(),
      gw2RedisSub?.quit(),
    ]);
    await pgEnv?.stop();
    await redisEnv?.stop();
  });

  it("Scenario A: 5 clients across 2 Gateways converge identically and match DB state", async () => {
    const docId = await createDoc("Spike02 Scenario A");
    const users = await Promise.all([
      registerAndJoin("a1@acme.local", "A1"),
      registerAndJoin("a2@acme.local", "A2"),
      registerAndJoin("a3@acme.local", "A3"),
      registerAndJoin("a4@acme.local", "A4"),
    ]);

    // 3 peers on gw1, 2 peers on gw2
    const peers = await Promise.all([
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw1Url, allowedOrigin, docId, jwt: ownerJwt }),
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw1Url, allowedOrigin, docId, jwt: users[0].jwt }),
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw1Url, allowedOrigin, docId, jwt: users[1].jwt }),
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw2Url, allowedOrigin, docId, jwt: users[2].jwt }),
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw2Url, allowedOrigin, docId, jwt: users[3].jwt }),
    ]);

    // Concurrent staggered writes from all 5 peers (append safely at doc end per peer step)
    await Promise.all(
      peers.map(async (p, idx) => {
        for (let step = 0; step < 5; step++) {
          const endPos = readDocText(p.ydoc).length;
          p.insertText(endPos, `[P${idx}:${step}]`);
          await new Promise((r) => setTimeout(r, 15));
        }
        await p.waitForAck();
      }),
    );

    const expectedTokens = peers.flatMap((_, idx) =>
      [0, 1, 2, 3, 4].map((step) => `[P${idx}:${step}]`),
    );

    await Promise.all(
      peers.map(async (p) => {
        for (const tok of expectedTokens) {
          await p.waitForTextIncludes(tok, 8000);
        }
      }),
    );

    const canonical = readDocText(peers[0]!.ydoc);
    for (const p of peers) {
      expect(readDocText(p.ydoc)).toBe(canonical);
    }

    // Disconnect peers so Gateway flushes remaining buffered updates to DB immediately
    await Promise.all(peers.map((p) => p.disconnect()));
    await waitForCondition(async () => (await getDocTextFromDb(docId)) === canonical, 10_000);
  });

  it("Scenario B: offline edits stay unconfirmed, survive reconnect, and merge cleanly without loss", async () => {
    const docId = await createDoc("Spike02 Scenario B");
    const bob = await registerAndJoin("bob-b@acme.local", "Bob B");

    const alicePeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw1Url,
      allowedOrigin,
      docId,
      jwt: ownerJwt,
    });
    const bobPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      docId,
      jwt: bob.jwt,
    });

    alicePeer.insertText(0, "Base ");
    await alicePeer.waitForAck();
    await bobPeer.waitForTextIncludes("Base ");

    // Bob goes offline
    await bobPeer.disconnect();
    expect(bobPeer.isOnline).toBe(false);

    // While offline, both edit concurrently
    alicePeer.insertText(5, "AliceOnline ");
    await alicePeer.waitForAck();

    bobPeer.insertText(5, "BobOffline ");
    expect(bobPeer.lastAckClock).toBeLessThan(bobPeer.localClockTarget);

    // Bob reconnects -> SyncStep1/2 exchanges offline delta & confirms ACK
    await bobPeer.connect();
    await bobPeer.waitForAck();
    await alicePeer.waitForTextIncludes("BobOffline ");
    await bobPeer.waitForTextIncludes("AliceOnline ");

    const converged = readDocText(alicePeer.ydoc);
    expect(readDocText(bobPeer.ydoc)).toBe(converged);
    expect(converged).toContain("Base ");
    expect(converged).toContain("AliceOnline ");
    expect(converged).toContain("BobOffline ");

    await Promise.all([alicePeer.disconnect(), bobPeer.disconnect()]);
    await waitForCondition(async () => (await getDocTextFromDb(docId)) === converged, 10_000);
  });

  it("Scenario C: concurrent Worker compaction merges updates with 0 loss & least-privilege worker role", async () => {
    const docId = await createDoc("Spike02 Scenario C");
    const u2 = await registerAndJoin("carol-c@acme.local", "Carol C");

    // Verify worker_system_user least privilege strictly enforced
    const denyAcl = pgEnv.workerPool.query(`SELECT * FROM doc_acls LIMIT 1`);
    await expect(denyAcl).rejects.toThrow(/permission denied/i);
    const denyVersions = pgEnv.workerPool.query(`SELECT * FROM doc_named_versions LIMIT 1`);
    await expect(denyVersions).rejects.toThrow(/permission denied/i);

    const p1 = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw1Url,
      allowedOrigin,
      docId,
      jwt: ownerJwt,
    });
    const p2 = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      docId,
      jwt: u2.jwt,
    });

    let stopCompaction = false;
    let totalCompacted = 0;
    const compactorLoop = (async () => {
      while (!stopCompaction) {
        const res = await compactDocumentUpdates(pgEnv.workerPool, wsId, docId);
        if (res.compacted) totalCompacted += res.mergedCount;
        await new Promise((r) => setTimeout(r, 80));
      }
    })();

    const burstTokens: string[] = [];
    for (let i = 0; i < 40; i++) {
      const tokA = `|A${i}|`;
      const tokB = `|B${i}|`;
      burstTokens.push(tokA, tokB);
      p1.insertText(readDocText(p1.ydoc).length, tokA);
      p2.insertText(readDocText(p2.ydoc).length, tokB);
      await new Promise((r) => setTimeout(r, 25));
    }

    await Promise.all([p1.waitForAck(), p2.waitForAck()]);
    await Promise.all(
      burstTokens.map(async (tok) => {
        await p1.waitForTextIncludes(tok, 8000);
        await p2.waitForTextIncludes(tok, 8000);
      }),
    );

    await Promise.all([p1.disconnect(), p2.disconnect()]);
    const expectedText = readDocText(p1.ydoc);
    await waitForCondition(async () => (await getDocTextFromDb(docId)) === expectedText, 10_000);

    // Dừng compactor nền trước rồi chạy lượt compact chốt sổ để tránh race
    stopCompaction = true;
    await compactorLoop;
    const finalCompact = await compactDocumentUpdates(pgEnv.workerPool, wsId, docId);
    if (finalCompact.compacted) totalCompacted += finalCompact.mergedCount;

    const remainingUpdates = await pgEnv.ownerPool.query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM doc_yjs_updates WHERE document_id = $1`,
      [docId],
    );
    const snapRow = await pgEnv.ownerPool.query<{ snapshot_version: number }>(
      `SELECT snapshot_version FROM doc_snapshots WHERE document_id = $1 ORDER BY snapshot_version DESC LIMIT 1`,
      [docId],
    );

    expect(Number(remainingUpdates.rows[0]!.c)).toBe(0);
    expect(snapRow.rows[0]?.snapshot_version ?? 0).toBeGreaterThanOrEqual(1);
    expect(totalCompacted).toBeGreaterThanOrEqual(1);

    const dbText = await getDocTextFromDb(docId);
    expect(dbText).toBe(readDocText(p1.ydoc));
    for (const tok of burstTokens) {
      expect(dbText).toContain(tok);
    }
  });

  it("Scenario D: crashed Gateway mid-400ms buffer drops un-flushed DB write, recovered by surviving client", async () => {
    const docId = await createDoc("Spike02 Scenario D Crash");
    const dave = await registerAndJoin("dave-d@acme.local", "Dave D");

    const crashRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const crashRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const gwCrash = createGatewayServer({
      gwId: "gw-crash-sim",
      redis: crashRedis,
      redisSub: crashRedisSub,
      metrics: createServiceMetrics("test-gd4a-crash"),
      logger: createLogger("test-gd4a-crash"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      yjsDebounceMs: 4000, // Cố tình giữ lâu trong bộ đệm 4s để mô phỏng sập nguồn trước lúc flush
    });
    await new Promise<void>((r) => gwCrash.server.listen(0, "127.0.0.1", r));
    const gwCrashUrl = `ws://127.0.0.1:${(gwCrash.server.address() as AddressInfo).port}`;

    const davePeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gwCrashUrl,
      allowedOrigin,
      docId,
      jwt: dave.jwt,
    });

    davePeer.insertText(0, "BufferedBeforeCrash ");
    await davePeer.waitForAck();

    // Đảm bảo dữ liệu vẫn nằm trong RAM Gateway chứ chưa ghi DB (cửa sổ rủi ro 400ms khi sập cả client)
    const statsBeforeCrash = gwCrash.getDocRoomStats(wsId, docId);
    expect(statsBeforeCrash?.pendingUpdates).toBeGreaterThanOrEqual(1);

    await gwCrash.simulateCrashWithoutFlush();
    await Promise.all([crashRedis.quit(), crashRedisSub.quit()]);

    // Kiểm tra DB ngay sau sập nguồn (chưa chứa BufferedBeforeCrash nếu client không kết nối lại)
    expect(await getDocTextFromDb(docId)).not.toContain("BufferedBeforeCrash");

    // Khi client sống sót nối sang Gateway dự phòng (gw2), SyncStep1/2 tự phục hồi toàn bộ buffer
    const recoveredPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      docId,
      jwt: dave.jwt,
      autoConnect: false,
    });
    // Áp dụng lại state còn lưu ở client trước lúc mất kết nối (như IndexedDB trên trình duyệt)
    Y.applyUpdate(recoveredPeer.ydoc, Y.encodeStateAsUpdate(davePeer.ydoc), "indexeddb");
    await recoveredPeer.connect();
    await recoveredPeer.waitForAck();
    await recoveredPeer.disconnect();

    await waitForCondition(
      async () => (await getDocTextFromDb(docId)).includes("BufferedBeforeCrash"),
      5000,
    );
  });

  it("Scenario E: ACL per-update check, live downgrade <=2s, periodic fallback, oversized frame, Guest 404 & Named Versions", async () => {
    const docId = await createDoc("Spike02 Scenario E Security", "RESTRICTED", "VIEWER");
    const editorUser = await registerAndJoin("ed-e@acme.local", "Editor E");
    const viewerUser = await registerAndJoin("vw-e@acme.local", "Viewer E");
    const guestNoGrant = await registerAndJoin("guest-no-doc@acme.local", "Guest Out", "GUEST", []);

    // Guest without doc grant receives 404
    const guestHttp = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}`, {
      headers: { Authorization: `Bearer ${guestNoGrant.jwt}` },
    });
    expect(guestHttp.status).toBe(404);

    // Grant Viewer + Editor
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}/acls`, {
      method: "PUT",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ userId: viewerUser.userId, role: "VIEWER" }),
    });
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}/acls`, {
      method: "PUT",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ userId: editorUser.userId, role: "EDITOR" }),
    });

    const ownerPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw1Url,
      allowedOrigin,
      docId,
      jwt: ownerJwt,
    });
    const viewerPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      docId,
      jwt: viewerUser.jwt,
    });

    // VIEWER cannot forge a binary Yjs write frame
    const forgedDoc = new Y.Doc();
    getOrCreateParagraphText(forgedDoc).insert(0, "FORGED_BY_VIEWER");
    const forgedEnc = encoding.createEncoder();
    encoding.writeVarUint(forgedEnc, DOC_MSG_SYNC);
    syncProtocol.writeUpdate(forgedEnc, Y.encodeStateAsUpdate(forgedDoc));
    viewerPeer.ws!.send(encoding.toUint8Array(forgedEnc));

    const writeRejectedCtrl = await viewerPeer.waitForCtrl((c) => c.kind === "WRITE_REJECTED");
    expect(writeRejectedCtrl.code).toBe("FORBIDDEN_WRITE");
    const viewerClosed = await viewerPeer.waitForClose();
    expect(viewerClosed.code).toBe(4003);

    // Oversized frame rejected with 4009 FRAME_TOO_LARGE
    const oversizePeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw1Url,
      allowedOrigin,
      docId,
      jwt: ownerJwt,
    });
    oversizePeer.ws!.send(Buffer.alloc(MAX_YJS_FRAME_BYTES + 128, 1));
    const frameTooLargeCtrl = await oversizePeer.waitForCtrl((c) => c.kind === "FRAME_TOO_LARGE");
    expect(frameTooLargeCtrl.kind).toBe("FRAME_TOO_LARGE");
    expect((await oversizePeer.waitForClose()).code).toBe(4009);

    // Editor writes initial version + Named Version + live downgrade EDITOR -> VIEWER <= 2s
    const editorPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      docId,
      jwt: editorUser.jwt,
    });
    editorPeer.insertText(0, "Approved V1 Text");
    await editorPeer.waitForAck();
    await ownerPeer.waitForTextIncludes("Approved V1 Text");
    // Đợi Gateway flush bản V1 xuống PostgreSQL trước khi tạo Named Version
    await waitForCondition(
      async () => (await getDocTextFromDb(docId)) === "Approved V1 Text",
      10_000,
    );

    const verRes = await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}/versions`, {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ name: "Baseline V1" }),
    });
    expect(verRes.status).toBe(201);
    const { id: versionId } = (await verRes.json()) as { id: string };

    // Live downgrade EDITOR -> VIEWER and measure revocation latency <= 2s
    const downgradeSentAt = Date.now();
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}/acls`, {
      method: "PUT",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ userId: editorUser.userId, role: "VIEWER" }),
    });
    const roleChanged = await editorPeer.waitForCtrl(
      (c) => c.kind === "DOC_ROLE_CHANGED" && c.newRole === "VIEWER",
    );
    const revokeLatencyMs = roleChanged.receivedAtMs - downgradeSentAt;
    expect(revokeLatencyMs).toBeLessThanOrEqual(2000);
    expect(editorPeer.role).toBe("VIEWER");

    // Subsequent write from downgraded editor is rejected
    editorPeer.insertText(0, "ILLEGAL_AFTER_DOWNGRADE");
    const postDowngradeReject = await editorPeer.waitForCtrl((c) => c.kind === "WRITE_REJECTED");
    expect(postDowngradeReject.kind).toBe("WRITE_REJECTED");
    await editorPeer.waitForClose();

    // Test periodic revalidation when ctrl:revoke is missed (e.g. re-promote, connect, break pubsub, revoke to NONE, run triggerRevalidateNow)
    await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}/acls`, {
      method: "PUT",
      headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ userId: editorUser.userId, role: "EDITOR" }),
    });
    const fallbackPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      docId,
      jwt: editorUser.jwt,
    });
    // Simulate lost ctrl:revoke by modifying ACL directly in SQL bypassing Redis publish
    await pgEnv.ownerPool.query(
      `DELETE FROM doc_acls WHERE workspace_id = $1 AND document_id = $2 AND user_id = $3`,
      [wsId, docId, editorUser.userId],
    );
    await gw2.triggerRevalidateNow();
    const revokedCtrl = await fallbackPeer.waitForCtrl((c) => c.kind === "DOC_ACCESS_REVOKED");
    expect(revokedCtrl.newRole).toBe("NONE");
    expect((await fallbackPeer.waitForClose()).code).toBe(4003);

    // Owner edits past Baseline V1, wait for Gateway debounce flush to DB, then restores Baseline V1 cleanly via new CRDT delta
    ownerPeer.insertText(readDocText(ownerPeer.ydoc).length, " + Unwanted Extra");
    await ownerPeer.waitForAck();
    expect(readDocText(ownerPeer.ydoc)).toContain("Unwanted Extra");
    await waitForCondition(
      async () => (await getDocTextFromDb(docId)).includes("Unwanted Extra"),
      10_000,
    );

    const restoreRes = await fetch(
      `${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}/versions/${versionId}/restore`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerJwt}` },
      },
    );
    expect(restoreRes.status).toBe(200);
    await waitForCondition(() => readDocText(ownerPeer.ydoc) === "Approved V1 Text", 10_000);
    await ownerPeer.disconnect();
    expect(await getDocTextFromDb(docId)).toBe("Approved V1 Text");
  });

  it("Randomized Fuzz Test (250 rounds): multi-GW concurrent edits, disconnects, compactions & role flips converge bit-for-bit", async () => {
    const docId = await createDoc("GD4a Multi-GW Fuzz");
    const rand = mulberry32(4041337);
    const members = await Promise.all([
      registerAndJoin("fz1@acme.local", "FZ1"),
      registerAndJoin("fz2@acme.local", "FZ2"),
      registerAndJoin("fz3@acme.local", "FZ3"),
    ]);

    const peers = await Promise.all([
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw1Url, allowedOrigin, docId, jwt: ownerJwt }),
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw1Url, allowedOrigin, docId, jwt: members[0].jwt }),
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw2Url, allowedOrigin, docId, jwt: members[1].jwt }),
      createYjsTestPeer({ apiBaseUrl, gwUrl: gw2Url, allowedOrigin, docId, jwt: members[2].jwt }),
    ]);

    for (let step = 0; step < 250; step++) {
      const idx = Math.floor(rand() * peers.length);
      const p = peers[idx]!;
      const roll = rand();

      if (roll < 0.65) {
        if (p.role === "OWNER" || p.role === "EDITOR") {
          const curLen = readDocText(p.ydoc).length;
          const pos = curLen === 0 ? 0 : Math.floor(rand() * (curLen + 1));
          p.insertText(pos, `[${step % 10}]`);
        }
      } else if (roll < 0.8) {
        if (p.role === "OWNER" || p.role === "EDITOR") {
          const curLen = readDocText(p.ydoc).length;
          if (curLen > 2) {
            p.deleteText(Math.floor(rand() * (curLen - 1)), 1);
          }
        }
      } else if (roll < 0.9) {
        if (p.isOnline) {
          await p.disconnect();
        } else {
          await p.connect();
        }
      } else if (roll < 0.96) {
        await compactDocumentUpdates(pgEnv.workerPool, wsId, docId);
      } else {
        // Flip membership role temporarily between VIEWER and EDITOR for non-owner peer
        if (idx > 0 && p.isOnline) {
          const uId = members[idx - 1]!.userId;
          const nextRole = p.role === "EDITOR" ? "VIEWER" : "EDITOR";
          // Đợi ACK các frame sửa vừa gửi trước khi hạ quyền để tránh race ngắt socket ngoài ý muốn
          if (nextRole === "VIEWER") {
            await p.waitForAck(10_000);
          }
          p.setEditableLocal(nextRole === "EDITOR");
          const ctrlOffset = p.ctrlEvents.length;
          await fetch(`${apiBaseUrl}/api/v1/workspaces/${wsId}/docs/${docId}/acls`, {
            method: "PUT",
            headers: { "content-type": "application/json", Authorization: `Bearer ${ownerJwt}` },
            body: JSON.stringify({ userId: uId, role: nextRole }),
          });
          await waitForCondition(
            () =>
              p.ctrlEvents
                .slice(ctrlOffset)
                .some((c) => c.kind === "DOC_ROLE_CHANGED" && c.newRole === nextRole),
            10_000,
          );
        }
      }
    }

    // Reconnect every peer, wait for full convergence, flush, and assert zero divergence
    for (const p of peers) {
      if (!p.isOnline) await p.connect();
    }
    await waitForCondition(
      () =>
        peers.every(
          (p) =>
            readDocText(p.ydoc) === readDocText(peers[0]!.ydoc) &&
            p.lastAckClock >= p.localClockTarget,
        ),
      10_000,
    );

    const finalText = readDocText(peers[0]!.ydoc);
    for (const p of peers) {
      expect(readDocText(p.ydoc)).toBe(finalText);
      await p.disconnect();
    }

    await waitForCondition(async () => (await getDocTextFromDb(docId)) === finalText, 8000);
    await compactDocumentUpdates(pgEnv.workerPool, wsId, docId);
    expect(await getDocTextFromDb(docId)).toBe(finalText);
  });

  it("blocks raw Yjs CRDT clients from injecting javascript:/data: links, on* attrs, or out-of-schema XML nodes", async () => {
    const docId = await createDoc("GD4a XSS Raw CRDT Defense");
    const observer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw1Url,
      allowedOrigin,
      docId,
      jwt: ownerJwt,
    });
    observer.insertText(0, "Safe Baseline");
    await observer.waitForAck();

    const makeMaliciousUpdate = (build: (yd: Y.Doc) => void): Uint8Array => {
      const xd = new Y.Doc();
      build(xd);
      return Y.encodeStateAsUpdate(xd);
    };

    const payloads: Array<{ name: string; update: Uint8Array }> = [
      {
        name: "javascript link mark",
        update: makeMaliciousUpdate((xd) => {
          const t = getOrCreateParagraphText(xd);
          t.insert(0, "Click", { link: { href: "javascript:alert(1)" } });
        }),
      },
      {
        name: "data URI link mark",
        update: makeMaliciousUpdate((xd) => {
          const t = getOrCreateParagraphText(xd);
          t.insert(0, "DataLink", { link: { href: "data:text/html,<script>alert(1)</script>" } });
        }),
      },
      {
        name: "out-of-schema script node + onerror attr",
        update: makeMaliciousUpdate((xd) => {
          const frag = xd.getXmlFragment("default");
          const el = new Y.XmlElement("script");
          el.setAttribute("onerror", "alert(1)");
          frag.insert(0, [el]);
        }),
      },
      {
        name: "disallowed onclick format mark",
        update: makeMaliciousUpdate((xd) => {
          const t = getOrCreateParagraphText(xd);
          t.insert(0, "ClickAttr", { onclick: "alert(1)" });
        }),
      },
    ];

    for (const pCase of payloads) {
      const rogue = await createYjsTestPeer({
        apiBaseUrl,
        gwUrl: gw2Url,
        allowedOrigin,
        docId,
        jwt: ownerJwt,
      });
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, DOC_MSG_SYNC);
      syncProtocol.writeUpdate(enc, pCase.update);
      rogue.ws!.send(encoding.toUint8Array(enc));

      const rej = await rogue.waitForCtrl((c) => c.kind === "WRITE_REJECTED");
      expect(rej.code, `Expected rejection for ${pCase.name}`).toBe("UNSAFE_CRDT_PAYLOAD");
      const closed = await rogue.waitForClose();
      expect(closed.code).toBe(4003);
    }

    await new Promise((r) => setTimeout(r, 250));
    expect(readDocText(observer.ydoc)).toBe("Safe Baseline");
    await observer.disconnect();
    expect(await getDocTextFromDb(docId)).toBe("Safe Baseline");
  });

  it("overrides Awareness identity from authenticated session and enforces awareness frame size and rate limits", async () => {
    const docId = await createDoc("GD4a Awareness Hardening");
    const spoofer = await registerAndJoin("bob-awr@acme.local", "Real Bob Name");

    const ownerPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw2Url,
      allowedOrigin,
      docId,
      jwt: ownerJwt,
    });
    const spooferPeer = await createYjsTestPeer({
      apiBaseUrl,
      gwUrl: gw1Url,
      allowedOrigin,
      docId,
      jwt: spoofer.jwt,
    });

    // Client gửi frame Awareness giả mạo userId & displayName của sếp ("CEO Spoofed")
    const fakeEnc = encoding.createEncoder();
    encoding.writeVarUint(fakeEnc, 1);
    encoding.writeVarUint(fakeEnc, spooferPeer.ydoc.clientID);
    encoding.writeVarUint(fakeEnc, 1);
    encoding.writeVarString(
      fakeEnc,
      JSON.stringify({
        user: {
          userId: "00000000-0000-0000-0000-000000000001",
          name: "CEO Spoofed",
          color: "#123456",
        },
        cursor: { anchor: 0, head: 0 },
      }),
    );
    const frameEnc = encoding.createEncoder();
    encoding.writeVarUint(frameEnc, DOC_MSG_AWARENESS);
    encoding.writeVarUint8Array(frameEnc, encoding.toUint8Array(fakeEnc));
    spooferPeer.ws!.send(encoding.toUint8Array(frameEnc));

    await waitForCondition(() => {
      const states = Array.from(ownerPeer.awareness.getStates().values()) as Array<{
        user?: { userId?: string; name?: string; color?: string };
      }>;
      return states.some((s) => s.user?.userId === spoofer.userId);
    }, 5000);

    const receivedStates = Array.from(ownerPeer.awareness.getStates().values()) as Array<{
      user?: { userId?: string; name?: string; color?: string };
    }>;
    const spooferEntry = receivedStates.find((s) => s.user?.userId === spoofer.userId);
    expect(spooferEntry?.user?.name).toBe("Real Bob Name");
    expect(spooferEntry?.user?.color).toBe("#123456");
    expect(receivedStates.some((s) => s.user?.name === "CEO Spoofed")).toBe(false);

    // Spam awareness vượt ngưỡng mặc định 30 frames / 5s -> nhận AWARENESS_RATE_LIMITED
    for (let i = 0; i < 35; i++) {
      const burstAwr = encoding.createEncoder();
      encoding.writeVarUint(burstAwr, 1);
      encoding.writeVarUint(burstAwr, spooferPeer.ydoc.clientID);
      encoding.writeVarUint(burstAwr, 10 + i);
      encoding.writeVarString(burstAwr, JSON.stringify({ user: { name: "Spam" } }));
      const msgEnc = encoding.createEncoder();
      encoding.writeVarUint(msgEnc, DOC_MSG_AWARENESS);
      encoding.writeVarUint8Array(msgEnc, encoding.toUint8Array(burstAwr));
      spooferPeer.ws!.send(encoding.toUint8Array(msgEnc));
    }
    const awrRateLimited = await spooferPeer.waitForCtrl(
      (c) => c.kind === "AWARENESS_RATE_LIMITED",
    );
    expect(awrRateLimited.kind).toBe("AWARENESS_RATE_LIMITED");

    // Awareness frame > 4 KiB bị từ chối và đóng kết nối 4009 AWARENESS_TOO_LARGE
    const bigAwrEnc = encoding.createEncoder();
    encoding.writeVarUint(bigAwrEnc, 1);
    encoding.writeVarUint(bigAwrEnc, spooferPeer.ydoc.clientID);
    encoding.writeVarUint(bigAwrEnc, 999);
    encoding.writeVarString(bigAwrEnc, JSON.stringify({ pad: "x".repeat(5000) }));
    const bigMsg = encoding.createEncoder();
    encoding.writeVarUint(bigMsg, DOC_MSG_AWARENESS);
    encoding.writeVarUint8Array(bigMsg, encoding.toUint8Array(bigAwrEnc));
    spooferPeer.ws!.send(encoding.toUint8Array(bigMsg));

    const awrTooLarge = await spooferPeer.waitForCtrl((c) => c.kind === "AWARENESS_TOO_LARGE");
    expect(awrTooLarge.kind).toBe("AWARENESS_TOO_LARGE");
    expect((await spooferPeer.waitForClose()).code).toBe(4009);

    await ownerPeer.disconnect();
  });

  it("enforces max doc size limit, per-user update rate limit, and max open rooms per gateway", async () => {
    const [d1, d2, d3] = await Promise.all([
      createDoc("Limit Doc 1"),
      createDoc("Limit Doc 2"),
      createDoc("Limit Doc 3"),
    ]);

    const limRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const limRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const limGw = createGatewayServer({
      gwId: "gw-limits-test",
      redis: limRedis,
      redisSub: limRedisSub,
      metrics: createServiceMetrics("test-gd4a-lim"),
      logger: createLogger("test-gd4a-lim"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      yjsDebounceMs: 120,
      yjsMaxFrameBytes: 4096,
      yjsMaxDocStateBytes: 512,
      yjsRateLimitMax: 5,
      yjsMaxRoomsPerGateway: 2,
    });
    await new Promise<void>((r) => limGw.server.listen(0, "127.0.0.1", r));
    const limGwUrl = `ws://127.0.0.1:${(limGw.server.address() as AddressInfo).port}`;

    try {
      // 1. Max rooms per gateway = 2: Doc 1 & Doc 2 thành công; Doc 3 bị từ chối 4013 ROOM_LIMIT_EXCEEDED
      const peer1 = await createYjsTestPeer({
        apiBaseUrl,
        gwUrl: limGwUrl,
        allowedOrigin,
        docId: d1,
        jwt: ownerJwt,
      });
      const peer2 = await createYjsTestPeer({
        apiBaseUrl,
        gwUrl: limGwUrl,
        allowedOrigin,
        docId: d2,
        jwt: ownerJwt,
      });

      const tk3Res = await fetch(`${apiBaseUrl}/api/v1/ws-ticket`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      const { ticket: tk3 } = (await tk3Res.json()) as { ticket: string };
      const room3Rejected = await new Promise<{ kind?: string; closeCode: number }>((resolve) => {
        const ws3 = new WsClient(`${limGwUrl}/ws/docs/${d3}?ticket=${encodeURIComponent(tk3)}`, {
          headers: { Origin: allowedOrigin },
        });
        let kind: string | undefined;
        ws3.on("message", (raw) => {
          const dec = decoding.createDecoder(new Uint8Array(Buffer.from(raw as Buffer)));
          if (decoding.readVarUint(dec) === DOC_MSG_CTRL) {
            kind = (JSON.parse(decoding.readVarString(dec)) as { kind?: string }).kind;
          }
        });
        ws3.on("close", (code) => resolve({ kind, closeCode: code }));
      });
      expect(room3Rejected).toEqual({ kind: "ROOM_LIMIT_EXCEEDED", closeCode: 4013 });

      // 2. Per-user update rate limit = 5/5s trên d1 -> update thứ 6+ bị từ chối RATE_LIMITED
      for (let i = 0; i < 8; i++) {
        peer1.insertText(0, `R${i}`);
      }
      const rateCtrl = await peer1.waitForCtrl((c) => c.kind === "RATE_LIMITED");
      expect(rateCtrl.kind).toBe("RATE_LIMITED");

      // 3. Max doc size = 512 bytes trên d2 -> vượt bị từ chối DOC_SIZE_LIMIT_EXCEEDED và đóng 4009
      peer2.insertText(0, "X".repeat(600));
      const sizeCtrl = await peer2.waitForCtrl((c) => c.kind === "DOC_SIZE_LIMIT_EXCEEDED");
      expect(sizeCtrl.kind).toBe("DOC_SIZE_LIMIT_EXCEEDED");
      expect((await peer2.waitForClose()).code).toBe(4009);

      await peer1.disconnect();
    } finally {
      await limGw.close();
      await Promise.allSettled([limRedis.quit(), limRedisSub.quit()]);
    }
  });

  it("evicts idle doc room after TTL while flushing pending updates first with 0 update loss", async () => {
    const docId = await createDoc("Idle Eviction Flush Doc");
    const evRedis = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const evRedisSub = new Redis({ host: redisEnv.host, port: redisEnv.port });
    const evGw = createGatewayServer({
      gwId: "gw-evict-test",
      redis: evRedis,
      redisSub: evRedisSub,
      metrics: createServiceMetrics("test-gd4a-evict"),
      logger: createLogger("test-gd4a-evict"),
      allowedOrigins: [allowedOrigin],
      internalApiUrl: apiBaseUrl,
      heartbeatIntervalMs: 60_000,
      yjsDebounceMs: 10_000, // Rất dài để chắc chắn flush là do idle eviction TTL chủ động kích hoạt
      yjsRoomIdleTtlMs: 200,
    });
    await new Promise<void>((r) => evGw.server.listen(0, "127.0.0.1", r));
    const evGwUrl = `ws://127.0.0.1:${(evGw.server.address() as AddressInfo).port}`;

    try {
      const peer = await createYjsTestPeer({
        apiBaseUrl,
        gwUrl: evGwUrl,
        allowedOrigin,
        docId,
        jwt: ownerJwt,
      });
      peer.insertText(0, "MustFlushBeforeEvict");
      await peer.waitForAck();
      await peer.disconnect();

      await waitForCondition(() => evGw.getDocRoomStats(wsId, docId) === null, 5000);
      expect(evGw.getSubscribedDocTopics()).not.toContain(`ws:${wsId}:doc:${docId}`);
      expect(await getDocTextFromDb(docId)).toBe("MustFlushBeforeEvict");
    } finally {
      await evGw.close();
      await Promise.allSettled([evRedis.quit(), evRedisSub.quit()]);
    }
  });

  it("Step 0.5: compaction triggers on byte threshold (< minUpdates) and emits lag alert + Prometheus metric after burst", async () => {
    const docId = await createDoc("Compaction Trigger & Lag Alert Doc");
    const docOwnerRes = await pgEnv.ownerPool.query<{ owner_id: string }>(
      `SELECT owner_id FROM documents WHERE id = $1`,
      [docId],
    );
    const creatorId = docOwnerRes.rows[0]!.owner_id;

    // 1) Ngưỡng kích thước (< 20 updates): chèn 2 updates lớn (~12 KiB) và ép minUpdates=20, minBytes=8192
    const bigDoc = new Y.Doc();
    bigDoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]);
    const bigParagraph = bigDoc.getXmlFragment("default").get(0) as Y.XmlElement;
    bigParagraph.insert(0, [new Y.XmlText("A".repeat(6000))]);
    const u1 = Y.encodeStateAsUpdate(bigDoc);

    const bigDoc2 = new Y.Doc();
    Y.applyUpdate(bigDoc2, u1);
    (bigDoc2.getXmlFragment("default").get(0) as Y.XmlElement).insert(0, [
      new Y.XmlText("B".repeat(6000)),
    ]);
    const u2 = Y.encodeStateAsUpdate(bigDoc2, Y.encodeStateVector(bigDoc));

    const client1 = await pgEnv.ownerPool.connect();
    try {
      await client1.query("BEGIN");
      await client1.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsId]);
      await client1.query(
        `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
         VALUES ($1, $2, $3, $4), ($1, $2, $5, $4)`,
        [wsId, docId, Buffer.from(u1), creatorId, Buffer.from(u2)],
      );
      await client1.query("COMMIT");
    } finally {
      client1.release();
    }

    const sizeTriggered = await compactAllPendingDocs(pgEnv.workerPool, 20, 8_192);
    expect(sizeTriggered.docsCompacted).toBeGreaterThanOrEqual(1);
    expect(sizeTriggered.totalUpdatesMerged).toBeGreaterThanOrEqual(2);
    const snapCheck = await pgEnv.ownerPool.query<{ snapshot_version: number; pending: string }>(
      `SELECT d.snapshot_version,
              (SELECT count(*) FROM doc_yjs_updates u WHERE u.document_id = d.id) AS pending
       FROM documents d WHERE d.id = $1`,
      [docId],
    );
    expect(snapCheck.rows[0]?.snapshot_version).toBeGreaterThanOrEqual(1);
    expect(Number(snapCheck.rows[0]?.pending ?? -1)).toBe(0);

    // 2) Ghi dồn dập làm tụt hậu compaction -> phát hiện lag + cảnh báo + metric Prometheus
    const burstDoc = new Y.Doc();
    burstDoc.getXmlFragment("default").insert(0, [new Y.XmlElement("paragraph")]);
    const burstText = new Y.XmlText();
    (burstDoc.getXmlFragment("default").get(0) as Y.XmlElement).insert(0, [burstText]);
    let runningSv = Y.encodeStateVector(burstDoc);
    const initDelta = Y.encodeStateAsUpdate(burstDoc);
    const client2 = await pgEnv.ownerPool.connect();
    try {
      await client2.query("BEGIN");
      await client2.query(`SELECT set_config('app.workspace_id', $1, true)`, [wsId]);
      await client2.query(
        `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
         VALUES ($1, $2, $3, $4)`,
        [wsId, docId, Buffer.from(initDelta), creatorId],
      );
      for (let i = 0; i < 24; i++) {
        burstText.insert(burstText.length, `_${i}`);
        const delta = Y.encodeStateAsUpdate(burstDoc, runningSv);
        runningSv = Y.encodeStateVector(burstDoc);
        await client2.query(
          `INSERT INTO doc_yjs_updates (workspace_id, document_id, update_blob, created_by)
           VALUES ($1, $2, $3, $4)`,
          [wsId, docId, Buffer.from(delta), creatorId],
        );
      }
      await client2.query("COMMIT");
    } finally {
      client2.release();
    }

    const workerMetrics = createServiceMetrics("test-worker-lag");
    const lagBefore = await inspectDocCompactionLag(
      pgEnv.workerPool,
      { warnMaxUpdatesPerDoc: 15 },
      workerMetrics,
      createLogger("test-worker-lag"),
    );
    expect(lagBefore.lagged).toBe(true);
    expect(lagBefore.stats.maxDocPendingUpdates).toBeGreaterThanOrEqual(25);
    expect(lagBefore.reasons[0]).toContain("maxDocPendingUpdates");

    const promBefore = await workerMetrics.registry.metrics();
    expect(promBefore).toMatch(/nexushub_doc_compaction_lag_warnings_total\{[^}]*\}\s+1/);
    expect(promBefore).toMatch(/nexushub_doc_compaction_pending_updates\{[^}]*\}\s+\d+/);

    const compactedBurst = await compactAllPendingDocs(pgEnv.workerPool, 20, 262_144);
    expect(compactedBurst.docsCompacted).toBeGreaterThanOrEqual(1);
    expect(compactedBurst.totalUpdatesMerged).toBeGreaterThanOrEqual(25);

    const lagAfter = await inspectDocCompactionLag(
      pgEnv.workerPool,
      { warnMaxUpdatesPerDoc: 15 },
      workerMetrics,
    );
    expect(lagAfter.lagged).toBe(false);
    expect(lagAfter.stats.maxDocPendingUpdates).toBeLessThan(15);
  });
});
