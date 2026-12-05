import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  assertProductionSecurityConfig,
  assertSeedDemoAllowed,
  ChannelReorderBuffer,
  DEFAULT_MAX_BUFFER_MESSAGES,
  MAX_EXPANDED_BUFFER_MESSAGES,
  createWsHeartbeatWatchdog,
  CreateChannelSchema,
  CreateInviteSchema,
  isAllowedDocLinkUrl,
  LARGE_CHANNEL_THRESHOLD,
  MAX_CHANNEL_MEMBERS,
  MAX_WORKSPACE_MEMBERS,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PasswordSchema,
  RegisterSchema,
  sanitizePastedDocHtml,
  sanitizeRenderDocHref,
  findUnsafeYjsUpdateReason,
  WorkspaceRoleSchema,
  WsEnvelopeSchema,
  type ChatMessageItem,
} from "./index.js";
import { createMeiliWorkspaceTenantToken } from "./meili-client.js";

describe("@nexushub/shared constants and schemas", () => {
  it("enforces Option b scale limits and unified large channel threshold", () => {
    expect(LARGE_CHANNEL_THRESHOLD).toBe(300);
    expect(MAX_WORKSPACE_MEMBERS).toBe(5000);
    expect(MAX_CHANNEL_MEMBERS).toBe(5000);
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(900);
  });

  it("validates workspace roles, invites, channels, and WS envelope", () => {
    expect(WorkspaceRoleSchema.parse("GUEST")).toBe("GUEST");
    expect(() => WorkspaceRoleSchema.parse("SUPERADMIN")).toThrow();

    const invite = CreateInviteSchema.parse({
      role: "GUEST",
      scopedResourceGrants: {
        channelIds: ["01936c8e-7b1a-7000-8000-000000000009"],
      },
    });
    expect(invite.expiresInHours).toBe(48);
    expect(invite.scopedResourceGrants.channelIds).toHaveLength(1);
    expect(invite.scopedResourceGrants.docIds).toEqual([]);

    const ch = CreateChannelSchema.parse({ name: "general" });
    expect(ch.type).toBe("PUBLIC");

    const validEnvelope = WsEnvelopeSchema.parse({
      v: 1,
      type: "chat.send",
      id: "01936c8e-7b1a-7000-8000-000000000001",
      ts: "2026-11-27T08:15:00.123Z",
      payload: { channelId: "ch-1" },
    });
    expect(validEnvelope.v).toBe(1);
  });

  it("enforces SRS password length policy without forcing special characters", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(12);
    expect(PASSWORD_MAX_LENGTH).toBe(128);

    // Chấp nhận passphrase thuần chữ thường >= 12 ký tự (theo NIST SP 800-63B & SRS)
    expect(PasswordSchema.safeParse("correct horse battery staple").success).toBe(true);
    expect(PasswordSchema.safeParse("twelvechars1").success).toBe(true);

    // Từ chối < 12 hoặc > 128 ký tự
    expect(PasswordSchema.safeParse("shortpass11").success).toBe(false);
    expect(PasswordSchema.safeParse("a".repeat(129)).success).toBe(false);

    expect(
      RegisterSchema.safeParse({
        email: "alice@example.com",
        password: "validpassphrase12",
        displayName: "Alice",
      }).success,
    ).toBe(true);
  });

  it("deduplicates, reorders out-of-order messages, and detects seq gaps for catch-up", () => {
    const buf = new ChannelReorderBuffer();
    const makeMsg = (seq: number): ChatMessageItem => ({
      id: `msg-${seq}`,
      workspaceId: "ws-1",
      channelId: "ch-1",
      seq,
      clientMessageId: `cmid-${seq}`,
      senderId: "u-1",
      senderDisplayName: "Alice",
      content: `hello ${seq}`,
      createdAt: "2026-11-28T00:00:00.000Z",
    });

    expect(buf.push(makeMsg(1))).toEqual({ inserted: true, gapAfterSeq: null });
    // Tin 3 đến trước tin 2 -> phát hiện lỗ hổng sau seq=1
    expect(buf.push(makeMsg(3))).toEqual({ inserted: true, gapAfterSeq: 1 });
    // Đẩy trùng tin 3 -> bỏ qua không nhân đôi
    expect(buf.push(makeMsg(3))).toEqual({ inserted: false, gapAfterSeq: 1 });
    // Tin 2 về bù -> lấp lỗ hổng, mảng sắp theo đúng seq 1, 2, 3
    expect(buf.push(makeMsg(2))).toEqual({ inserted: true, gapAfterSeq: null });
    expect(buf.getMessages().map((m) => m.seq)).toEqual([1, 2, 3]);

    // Heartbeat báo serverLastSeq=5 -> yêu cầu bù afterSeq=3
    expect(buf.observeServerLastSeq(5)).toBe(3);
  });

  it("triggers timeout after 2 missed heartbeat cycles and resets on activity", async () => {
    let pings = 0;
    let timeouts = 0;
    const watchdog = createWsHeartbeatWatchdog({
      heartbeatIntervalMs: 35,
      maxMissedCycles: 2,
      sendPing: () => {
        pings++;
      },
      onTimeout: () => {
        timeouts++;
      },
    });
    watchdog.start();
    await new Promise((r) => setTimeout(r, 45));
    expect(pings).toBe(1);
    expect(timeouts).toBe(0);

    // Có hoạt động từ server -> reset bộ đếm mất nhịp
    watchdog.recordActivity();
    await new Promise((r) => setTimeout(r, 45));
    expect(timeouts).toBe(0);

    // Im lặng hoàn toàn 2 chu kỳ -> kích hoạt onTimeout
    await new Promise((r) => setTimeout(r, 85));
    expect(timeouts).toBe(1);
    watchdog.stop();
  });

  it("buffers out-of-order edit, delete, and reaction events that arrive before base chat.message", () => {
    const buf = new ChannelReorderBuffer();
    const baseMsg = (seq: number): ChatMessageItem => ({
      id: `msg-${seq}`,
      workspaceId: "ws-1",
      channelId: "ch-1",
      seq,
      clientMessageId: `cmid-${seq}`,
      senderId: "u-1",
      senderDisplayName: "Alice",
      content: `original ${seq}`,
      createdAt: "2026-11-28T00:00:00.000Z",
    });

    buf.applyEdit(2, "edited before base arrived", "2026-11-28T00:00:05.000Z");
    buf.applyReaction(2, "👍", "u-2", true);
    buf.applyReaction(2, "👍", "u-2", true);
    buf.applyDelete(3, "2026-11-28T00:00:06.000Z");

    buf.push(baseMsg(1));
    buf.push(baseMsg(2));
    buf.push(baseMsg(3));

    const msgs = buf.getMessages();
    expect(msgs[1]?.content).toBe("edited before base arrived");
    expect(msgs[1]?.editedAt).toBe("2026-11-28T00:00:05.000Z");
    expect(msgs[1]?.reactions).toEqual([{ emoji: "👍", count: 1, userIds: ["u-2"] }]);
    expect(msgs[2]?.deletedAt).toBe("2026-11-28T00:00:06.000Z");
    expect(msgs[2]?.content).toBe("");
  });

  it("enforces monotonic editVersion, delete-wins-over-edit, and reactionVersion against ghost reactions", () => {
    const buf = new ChannelReorderBuffer();
    const baseMsg = (seq: number): ChatMessageItem => ({
      id: `m-${seq}`,
      workspaceId: "ws-1",
      channelId: "ch-1",
      seq,
      clientMessageId: `c-${seq}`,
      senderId: "u-1",
      senderDisplayName: "Alice",
      content: "orig",
      editVersion: 0,
      reactionVersion: 0,
      createdAt: "2026-11-30T00:00:00.000Z",
    });

    buf.push(baseMsg(1));
    // Bản edit v2 tới trước bản v1 (kể cả ISO bằng nhau hoặc muộn hơn giả định) -> v2 phải thắng
    buf.applyEdit(1, "edit v2", "2026-11-30T00:00:02.000Z", 2);
    buf.applyEdit(1, "stale edit v1", "2026-11-30T00:00:09.000Z", 1);
    expect(buf.getMessages()[0]?.content).toBe("edit v2");
    expect(buf.getMessages()[0]?.editVersion).toBe(2);

    // removeReaction (v2) tới TRƯỚC addReaction (v1) -> không hiện reaction ma
    buf.applyReaction(1, "🔥", "u-2", false, 2);
    buf.applyReaction(1, "🔥", "u-2", true, 1);
    expect(buf.getMessages()[0]?.reactions ?? []).toEqual([]);

    // Tin đã xoá thắng mọi edit đến sau (kể cả editVersion cao hơn)
    buf.push(baseMsg(2));
    buf.applyDelete(2, "2026-11-30T00:00:03.000Z");
    buf.applyEdit(2, "late resurrection", "2026-11-30T00:00:10.000Z", 99);
    expect(buf.getMessages()[1]?.deletedAt).toBe("2026-11-30T00:00:03.000Z");
    expect(buf.getMessages()[1]?.content).toBe("");
  });

  it("blocks javascript:/data:/vbscript: links and neutralizes XSS HTML in pasted doc content", () => {
    expect(isAllowedDocLinkUrl("https://nexushub.local/docs/1")).toBe(true);
    expect(isAllowedDocLinkUrl("http://127.0.0.1:3000/workspaces")).toBe(true);
    expect(isAllowedDocLinkUrl("mailto:team@nexushub.local")).toBe(true);
    expect(isAllowedDocLinkUrl("/workspaces/123")).toBe(true);

    expect(isAllowedDocLinkUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedDocLinkUrl("  JaVa\nScRiPt:alert(document.cookie)")).toBe(false);
    expect(isAllowedDocLinkUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isAllowedDocLinkUrl("vbscript:msgbox(1)")).toBe(false);
    expect(isAllowedDocLinkUrl("//evil.example.com/phish")).toBe(false);

    const dirtyHtml =
      '<p onclick="alert(1)">Hello <a href="javascript:alert(1)">bad</a> ' +
      '<a href="https://example.com" onmouseover="steal()">good</a></p>' +
      '<img src="x" onerror="alert(2)">' +
      '<svg onload="alert(3)"><script>alert(4)</script></svg>';
    const clean = sanitizePastedDocHtml(dirtyHtml);

    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/onerror|onclick|onload|onmouseover/i);
    expect(clean).not.toMatch(/<script|<svg|<img/i);
    expect(clean).toContain('href="https://example.com"');
    expect(clean).toContain("Hello");

    expect(sanitizeRenderDocHref("javascript:alert(1)")).toBe("#blocked-unsafe-uri");
    expect(sanitizeRenderDocHref("data:text/html,<script>1</script>")).toBe("#blocked-unsafe-uri");
    expect(sanitizeRenderDocHref("https://nexushub.local/docs/a")).toBe(
      "https://nexushub.local/docs/a",
    );
    expect(
      findUnsafeYjsUpdateReason(
        () => ({ structs: [{ content: { type: { nodeName: "script" } } }] }),
        new Uint8Array([1]),
      ),
    ).toBe("disallowed_xml_node:script");
    expect(
      findUnsafeYjsUpdateReason(
        () => ({ structs: [{ parentSub: "onerror", content: { arr: ["alert(1)"] } }] }),
        new Uint8Array([1]),
      ),
    ).toBe("unsafe_attr:onerror");
  });

  it("refuses seed:demo when NODE_ENV=production unless explicit opt-in flag & confirmation env are set", () => {
    expect(() => assertSeedDemoAllowed({ NODE_ENV: "development" }, [])).not.toThrow();
    expect(() => assertSeedDemoAllowed({ NODE_ENV: "production" }, [])).toThrow(/REFUSED/);
    expect(() =>
      assertSeedDemoAllowed({ NODE_ENV: "production" }, ["--allow-production-demo-seed"]),
    ).toThrow(/REFUSED/);
    expect(() =>
      assertSeedDemoAllowed(
        {
          NODE_ENV: "production",
          ALLOW_DEMO_SEED_IN_PRODUCTION: "YES_CREATE_DEMO_USERS",
        },
        ["--allow-production-demo-seed"],
      ),
    ).not.toThrow();

    // Kiểm tra script scripts/seed-demo.ts thực sự thoát khác 0 ngay tức thì khi NODE_ENV=production
    const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
    let exitStatus = 0;
    let stderrOutput = "";
    try {
      execFileSync(
        process.execPath,
        ["--experimental-strip-types", path.join(repoRoot, "scripts/seed-demo.ts")],
        {
          cwd: repoRoot,
          env: { ...process.env, NODE_ENV: "production" },
          encoding: "utf8",
          stdio: "pipe",
        },
      );
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      exitStatus = e.status ?? 1;
      stderrOutput = e.stderr ?? "";
    }
    expect(exitStatus).not.toBe(0);
    expect(stderrOutput).toContain("REFUSED");
  });

  it("refuses weak/default secrets or COOKIE_SECURE=false outside dev/test and accepts strong secrets", () => {
    // Dev/test bỏ qua để chạy kiểm thử cục bộ nhanh
    expect(() => assertProductionSecurityConfig("api", { NODE_ENV: "development" })).not.toThrow();

    // Production thiếu biến -> từ chối
    expect(() => assertProductionSecurityConfig("api", { NODE_ENV: "production" })).toThrow(
      /SECURITY CONFIG ERROR/,
    );

    const strongEnv: Record<string, string | undefined> = {
      NODE_ENV: "production",
      JWT_SECRET: "a9F2k8Lm3Qp7Vx4Zn1Wc6Yt5Rb0Hd8Jg2Ks4",
      INTERNAL_API_SECRET: "internal-9X2mQ7vP4kL8zR1w",
      REDIS_PASSWORD: "redis-Prod-7V4mQ9xL2kP8",
      PG_APP_PASS: "pgapp-Prod-6N3kM9xV2qW7",
      PG_AUTH_PASS: "pgauth-Prod-5B8jR2zK4pL9",
      PG_WORKER_PASS: "pgwork-Prod-8C4nT7vX1mQ6",
      PG_SEARCH_INDEXER_PASS: "pgsrch-Prod-4K9pV2mN7xQ3",
      PG_SCHEMA_OWNER_PASS: "pgmig-Prod-3D9hY6bN2wS5",
      MEILI_SEARCH_KEY: "meili-srch-9K4vM2pX7wQ8nL3zR",
      MEILI_INDEXER_KEY: "meili-idx-6H3nB8tV1qZ9mP4kW",
      COOKIE_SECURE: "true",
      ALLOWED_WS_ORIGINS: "https://chat.example.com",
    };

    const apiEnv = { ...strongEnv, MEILI_INDEXER_KEY: undefined };
    const workerEnv = { ...strongEnv, MEILI_SEARCH_KEY: undefined };
    const bootstrapEnv = {
      NODE_ENV: "production",
      MEILI_MASTER_KEY: "mMaster-8Q2wE6rT9yU3iO5pA7sD1fG4hJ0kL9zX",
    };

    expect(() => assertProductionSecurityConfig("api", apiEnv)).not.toThrow();
    expect(() => assertProductionSecurityConfig("gateway", strongEnv)).not.toThrow();
    expect(() => assertProductionSecurityConfig("worker", workerEnv)).not.toThrow();
    expect(() => assertProductionSecurityConfig("migrate", strongEnv)).not.toThrow();
    expect(() => assertProductionSecurityConfig("meili-bootstrap", bootstrapEnv)).not.toThrow();

    // Tách khóa Meilisearch: cấm truyền MEILI_MASTER_KEY hoặc MEILI_INDEXER_KEY vào API, cấm MEILI_MASTER_KEY vào Worker
    expect(() =>
      assertProductionSecurityConfig("api", {
        ...apiEnv,
        MEILI_MASTER_KEY: bootstrapEnv.MEILI_MASTER_KEY,
      }),
    ).toThrow(/MEILI_MASTER_KEY/);
    expect(() =>
      assertProductionSecurityConfig("api", {
        ...apiEnv,
        MEILI_INDEXER_KEY: strongEnv.MEILI_INDEXER_KEY,
      }),
    ).toThrow(/MEILI_INDEXER_KEY/);
    expect(() =>
      assertProductionSecurityConfig("api", {
        ...apiEnv,
        SEARCH_BENCH_ALLOW_SQL_MODE_HEADER: "true",
      }),
    ).toThrow(/SEARCH_BENCH_ALLOW_SQL_MODE_HEADER/);
    expect(() =>
      assertProductionSecurityConfig("api", {
        ...apiEnv,
        SEARCH_BENCH_ALLOW_SQL_MODE_HEADER: "false",
      }),
    ).toThrow(/SEARCH_BENCH_ALLOW_SQL_MODE_HEADER/);
    expect(() =>
      assertProductionSecurityConfig("api", {
        NODE_ENV: "development",
        SEARCH_BENCH_ALLOW_SQL_MODE_HEADER: "true",
      }),
    ).not.toThrow();
    expect(() =>
      assertProductionSecurityConfig("worker", {
        ...workerEnv,
        MEILI_MASTER_KEY: bootstrapEnv.MEILI_MASTER_KEY,
      }),
    ).toThrow(/MEILI_MASTER_KEY/);
    expect(() =>
      assertProductionSecurityConfig("api", {
        ...apiEnv,
        MEILI_SEARCH_KEY: "nexushub_meili_dev_key_12345",
      }),
    ).toThrow(/MEILI_SEARCH_KEY/);

    // Kiểm tra ký Meilisearch Tenant Token khoá cứng workspace_id (HS256)
    const tenantToken = createMeiliWorkspaceTenantToken({
      searchKey: apiEnv.MEILI_SEARCH_KEY!,
      searchKeyUid: "00000000-0000-4000-8800-000000000001",
      workspaceId: "01936c8e-7b1a-7000-8000-000000000009",
      ttlSeconds: 60,
    });
    const parts = tenantToken.split(".");
    expect(parts).toHaveLength(3);
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
      apiKeyUid: string;
      searchRules: Record<string, { filter: string }>;
    };
    expect(claims.apiKeyUid).toBe("00000000-0000-4000-8800-000000000001");
    expect(claims.searchRules.nexushub_search?.filter).toBe(
      'workspace_id = "01936c8e-7b1a-7000-8000-000000000009"',
    );
    expect(() =>
      createMeiliWorkspaceTenantToken({
        searchKey: apiEnv.MEILI_SEARCH_KEY!,
        searchKeyUid: "00000000-0000-4000-8800-000000000001",
        workspaceId: 'bad" OR 1=1',
      }),
    ).toThrow(/Invalid workspaceId/);

    // Dùng lại bí mật dev hoặc placeholder -> từ chối
    expect(() =>
      assertProductionSecurityConfig("api", {
        ...apiEnv,
        JWT_SECRET: "nexushub_dev_jwt_secret_minimum_32_bytes_key",
      }),
    ).toThrow(/JWT_SECRET/);

    expect(() =>
      assertProductionSecurityConfig("worker", {
        ...workerEnv,
        PG_WORKER_PASS: "worker_sys_dev_pass",
      }),
    ).toThrow(/PG_WORKER_PASS/);

    expect(() =>
      assertProductionSecurityConfig("api", {
        ...apiEnv,
        COOKIE_SECURE: "false",
      }),
    ).toThrow(/COOKIE_SECURE/);
  });

  it("evicts oldest messages and auxiliary metadata when exceeding DEFAULT_MAX_BUFFER_MESSAGES and bounds prependHistory (RSK-026)", () => {
    expect(DEFAULT_MAX_BUFFER_MESSAGES).toBe(500);
    expect(MAX_EXPANDED_BUFFER_MESSAGES).toBe(2_000);

    const buf = new ChannelReorderBuffer();
    const makeMsg = (seq: number): ChatMessageItem => ({
      id: `bounded-${seq}`,
      workspaceId: "ws-1",
      channelId: "ch-1",
      seq,
      clientMessageId: `cmid-bounded-${seq}`,
      senderId: "u-1",
      senderDisplayName: "Alice",
      content: `tin số ${seq}`,
      editVersion: 0,
      reactionVersion: 0,
      createdAt: "2026-12-04T00:00:00.000Z",
    });

    // Bơm 700 tin liên tiếp + edit/reaction/delete trên phần đầu để kiểm tra dọn Map/Set phụ
    for (let seq = 1; seq <= 700; seq++) {
      buf.push(makeMsg(seq));
      buf.applyEdit(seq, `edited ${seq}`, "2026-12-04T00:01:00.000Z", 1);
      buf.applyReaction(seq, "👍", "u-2", true, 1);
      if (seq <= 150) {
        buf.applyDelete(seq, "2026-12-04T00:02:00.000Z");
      }
    }

    const stats = buf.getBufferStats();
    expect(stats.size).toBe(DEFAULT_MAX_BUFFER_MESSAGES);
    expect(stats.evictedFloorSeq).toBe(200);
    expect(stats.evictedCount).toBe(200);
    expect(stats.deletedSeqCount).toBe(0);
    expect(stats.editVersionCount).toBe(DEFAULT_MAX_BUFFER_MESSAGES);
    expect(stats.reactionVersionCount).toBe(DEFAULT_MAX_BUFFER_MESSAGES);
    expect(buf.getOldestSeq()).toBe(201);
    expect(buf.getLatestSeq()).toBe(700);
    expect(buf.getHighestContiguousSeq()).toBe(700);

    // Sự kiện trễ của seq đã bị xả (<= 200) không làm phình lại Map/Set phụ
    buf.push(makeMsg(50));
    buf.applyEdit(50, "stale edit", "2026-12-04T00:03:00.000Z", 9);
    buf.applyDelete(50, "2026-12-04T00:03:00.000Z");
    buf.applyReaction(50, "❤️", "u-3", true, 5);
    expect(buf.getBufferStats().size).toBe(DEFAULT_MAX_BUFFER_MESSAGES);
    expect(buf.getBufferStats().deletedSeqCount).toBe(0);
    expect(buf.getBufferStats().pendingMutationKeys).toBe(0);

    // prependHistory mở rộng dần tối đa tới MAX_EXPANDED_BUFFER_MESSAGES (2.000) chứ không tăng vô hạn
    const smallBuf = new ChannelReorderBuffer(10);
    const seedItems = Array.from({ length: 10 }, (_, idx) => makeMsg(2_501 + idx));
    smallBuf.seed(seedItems);
    const giantHistory = Array.from({ length: 2_500 }, (_, idx) => makeMsg(idx + 1));
    const prependRes = smallBuf.prependHistory(giantHistory);

    const expandedStats = smallBuf.getBufferStats();
    expect(expandedStats.windowLimit).toBe(MAX_EXPANDED_BUFFER_MESSAGES);
    expect(expandedStats.size).toBe(MAX_EXPANDED_BUFFER_MESSAGES);
    expect(smallBuf.getOldestSeq()).toBe(511);
    expect(smallBuf.getLatestSeq()).toBe(2_510);
    expect(prependRes.cappedAtMax).toBe(true);
    expect(prependRes.retainedOlder).toBe(false);

    // Khi đã chạm trần 2.000 tin, prependHistory kế tiếp không làm rơi/nhảy cóc trang đã có
    const cappedAgain = smallBuf.prependHistory(
      Array.from({ length: 30 }, (_, idx) => makeMsg(481 + idx)),
    );
    expect(cappedAgain).toEqual({ retainedOlder: false, cappedAtMax: true });
    expect(smallBuf.getOldestSeq()).toBe(511);

    // Dữ liệu seq không hợp lệ (NaN / âm) bị bỏ qua an toàn
    const invalidRes = smallBuf.push({ ...makeMsg(9999), seq: Number.NaN });
    expect(invalidRes.inserted).toBe(false);
    expect(smallBuf.getBufferStats().size).toBe(MAX_EXPANDED_BUFFER_MESSAGES);
  });
});
