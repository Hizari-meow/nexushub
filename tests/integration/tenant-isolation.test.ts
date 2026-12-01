import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  assertNonBypassRlsConnection,
  auditLogs,
  channels,
  channelMembers,
  channelSequences,
  docAcls,
  docNamedVersions,
  docSnapshots,
  docYjsUpdates,
  documents,
  guestResourceGrants,
  messageIdempotencyKeys,
  messageMentions,
  messageReactions,
  messages,
  outboxEvents,
  readCursors,
  refreshSessions,
  wikiPageLinks,
  wikiPages,
  wikiSpaceMembers,
  wikiSpaces,
  withTenantTx,
  workspaceInvites,
  workspaceMemberships,
  workspaces,
} from "@nexushub/db";
import { ensureFuturePartitions } from "@nexushub/worker";
import { startPostgresTestEnv, type PostgresTestEnv } from "./helpers/containers.js";

describe("Tenant Isolation & Least-Privilege Role Security", () => {
  let env: PostgresTestEnv;
  const wsA = randomUUID();
  const wsB = randomUUID();
  const chA = randomUUID();
  const chB = randomUUID();
  const userA = randomUUID();

  beforeAll(async () => {
    env = await startPostgresTestEnv();

    await env.ownerPool.query(
      `INSERT INTO workspaces (id, slug, name) VALUES ($1, 'ws-a', 'Workspace A'), ($2, 'ws-b', 'Workspace B')`,
      [wsA, wsB],
    );

    await withTenantTx(env.appPool, wsA, async ({ db }) => {
      await db
        .insert(channels)
        .values({ id: chA, workspaceId: wsA, type: "PRIVATE", name: "secret-a" });
      await db.insert(channelSequences).values({ channelId: chA, workspaceId: wsA, lastSeq: 1 });
      await db
        .insert(channelMembers)
        .values({ workspaceId: wsA, channelId: chA, userId: userA, role: "MEMBER" });
      await db.insert(messages).values({
        id: randomUUID(),
        workspaceId: wsA,
        channelId: chA,
        seq: 1,
        clientMessageId: randomUUID(),
        senderId: userA,
        content: "Confidential A",
      });
      await db.insert(outboxEvents).values({
        workspaceId: wsA,
        aggregateType: "message",
        aggregateId: chA,
        eventType: "chat.message",
        payload: { secret: "A" },
      });
    });

    await withTenantTx(env.appPool, wsB, async ({ db }) => {
      await db
        .insert(channels)
        .values({ id: chB, workspaceId: wsB, type: "PRIVATE", name: "secret-b" });
    });
  });

  afterAll(async () => {
    await env?.stop();
  });

  it("blocks Workspace B from reading, updating, or deleting Workspace A records via repository", async () => {
    await withTenantTx(env.appPool, wsB, async ({ db }) => {
      const seenChannels = await db.select().from(channels).where(eq(channels.id, chA));
      expect(seenChannels).toHaveLength(0);

      const seenMsgs = await db.select().from(messages).where(eq(messages.workspaceId, wsA));
      expect(seenMsgs).toHaveLength(0);

      const updated = await db
        .update(channels)
        .set({ name: "hijacked" })
        .where(eq(channels.id, chA))
        .returning();
      expect(updated).toHaveLength(0);

      const deleted = await db.delete(channels).where(eq(channels.id, chA)).returning();
      expect(deleted).toHaveLength(0);
    });

    // Xác minh dữ liệu của Workspace A vẫn còn nguyên vẹn
    await withTenantTx(env.appPool, wsA, async ({ db }) => {
      const intact = await db.select().from(channels).where(eq(channels.id, chA));
      expect(intact).toHaveLength(1);
      expect(intact[0]?.name).toBe("secret-a");
    });
  });

  it("rejects inserting Workspace A data when SET LOCAL is bound to Workspace B (WITH CHECK)", async () => {
    let caughtError: unknown;
    try {
      await withTenantTx(env.appPool, wsB, async ({ db }) => {
        await db.insert(channels).values({
          id: randomUUID(),
          workspaceId: wsA,
          type: "PUBLIC",
          name: "spoofed",
        });
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeDefined();
    const drizzleErr = caughtError as {
      message?: string;
      cause?: { code?: string; message?: string };
    };
    const combinedMsg = `${drizzleErr.message ?? ""} ${drizzleErr.cause?.message ?? ""}`;
    expect(combinedMsg).toMatch(/row-level security policy/);
    expect(drizzleErr.cause?.code).toBe("42501");
  });

  it("returns empty on direct SELECT and rejects INSERT when SET LOCAL app.workspace_id is missing", async () => {
    const directRead = await env.appPool.query(`SELECT id FROM channels`);
    expect(directRead.rows).toHaveLength(0);

    const directMsgRead = await env.appPool.query(`SELECT id FROM messages`);
    expect(directMsgRead.rows).toHaveLength(0);

    await expect(
      env.appPool.query(
        `INSERT INTO channels (id, workspace_id, type, name) VALUES ($1, $2, 'PUBLIC', 'no-ctx')`,
        [randomUUID(), wsA],
      ),
    ).rejects.toThrow(/row-level security policy/);
  });

  it("denies worker_system_user from reading tenant chat tables (least privilege)", async () => {
    await expect(env.workerPool.query(`SELECT id FROM messages`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.workerPool.query(`SELECT id FROM channels`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.workerPool.query(`SELECT channel_id FROM channel_members`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.workerPool.query(`SELECT id FROM workspaces`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it("allows worker_system_user to create next 3 monthly partitions via SECURITY DEFINER", async () => {
    const created = await ensureFuturePartitions(env.workerPool, 3);
    expect(created).toHaveLength(4); // tháng hiện tại + 3 tháng tới
    for (const part of created) {
      expect(part).toMatch(/^messages_\d{4}_\d{2}$/);
    }
  });

  it("denies app_rls_user from executing ensure_messages_partitions", async () => {
    await expect(env.appPool.query(`SELECT public.ensure_messages_partitions(1)`)).rejects.toThrow(
      /permission denied for function ensure_messages_partitions/,
    );
  });

  it("denies app_rls_user from querying messages child partitions directly (existing and newly created)", async () => {
    const created = await ensureFuturePartitions(env.workerPool, 4);
    expect(created).toHaveLength(5);
    const currentPart = created[0]!;
    const newestPart = created[created.length - 1]!;

    await expect(env.appPool.query(`SELECT id FROM public.${currentPart}`)).rejects.toThrow(
      new RegExp(`permission denied for (?:table|relation) ${currentPart}`),
    );
    await expect(env.appPool.query(`SELECT id FROM public.${newestPart}`)).rejects.toThrow(
      new RegExp(`permission denied for (?:table|relation) ${newestPart}`),
    );
    await expect(
      withTenantTx(env.appPool, wsA, async ({ client }) => {
        await client.query(`SELECT id FROM public.${newestPart}`);
      }),
    ).rejects.toThrow(new RegExp(`permission denied for (?:table|relation) ${newestPart}`));
  });

  it("confirms workspaces catalog remains queryable by app_rls_user", async () => {
    const r = await env.appPool.query(`SELECT id FROM workspaces ORDER BY slug ASC`);
    expect(r.rows.length).toBeGreaterThanOrEqual(2);
    // Không dùng biến Drizzle unused: xác nhận schema workspaces export hợp lệ
    expect(workspaces.id.name).toBe("id");
  });

  it("denies worker_system_user from mutating outbox payload, workspace_id, or reading SENT rows", async () => {
    const outboxRowId = await withTenantTx(env.appPool, wsA, async ({ client }) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO outbox_events (workspace_id, aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, 'message', $2, 'chat.message', $3::jsonb)
         RETURNING id`,
        [wsA, randomUUID(), JSON.stringify({ channelId: chA, seq: 99 })],
      );
      return Number(inserted.rows[0]!.id);
    });

    // Không thể sửa payload, workspace_id, hoặc DELETE/INSERT outbox_events
    await expect(
      env.workerPool.query(
        `UPDATE outbox_events SET payload = '{"tampered":true}'::jsonb WHERE id = $1`,
        [outboxRowId],
      ),
    ).rejects.toThrow(/permission denied/);

    await expect(
      env.workerPool.query(`UPDATE outbox_events SET workspace_id = $1 WHERE id = $2`, [
        wsB,
        outboxRowId,
      ]),
    ).rejects.toThrow(/permission denied/);

    await expect(
      env.workerPool.query(`DELETE FROM outbox_events WHERE id = $1`, [outboxRowId]),
    ).rejects.toThrow(/permission denied/);

    // Đọc PENDING OK và cập nhật đúng 4 cột vận hành (status, sent_at, ...) OK
    const pendingBefore = await env.workerPool.query<{ id: string }>(
      `SELECT id FROM outbox_events WHERE id = $1`,
      [outboxRowId],
    );
    expect(pendingBefore.rows).toHaveLength(1);

    await env.workerPool.query(
      `UPDATE outbox_events SET status = 'SENT', sent_at = now() WHERE id = $1`,
      [outboxRowId],
    );

    // Không được sửa lại dòng đã chuyển sang SENT (policy UPDATE USING status = 'PENDING')
    const reUpdateSent = await env.workerPool.query(
      `UPDATE outbox_events SET retry_count = 99 WHERE id = $1`,
      [outboxRowId],
    );
    expect(reUpdateSent.rowCount).toBe(0);

    // Dữ liệu SENT lịch sử (> 1 phút) bị ẩn hoàn toàn khỏi worker_system_user
    await env.ownerPool.query(
      `UPDATE outbox_events SET sent_at = now() - interval '5 minutes' WHERE id = $1`,
      [outboxRowId],
    );
    const historicalRead = await env.workerPool.query<{ id: string }>(
      `SELECT id FROM outbox_events WHERE id = $1`,
      [outboxRowId],
    );
    expect(historicalRead.rows).toHaveLength(0);
  });

  it("refuses startup connection when role is SUPERUSER or BYPASSRLS and accepts app/worker/auth roles", async () => {
    await expect(assertNonBypassRlsConnection(env.appPool, "app_rls_user")).resolves.toEqual({
      roleName: "app_rls_user",
    });
    await expect(
      assertNonBypassRlsConnection(env.workerPool, "worker_system_user"),
    ).resolves.toEqual({
      roleName: "worker_system_user",
    });
    await expect(assertNonBypassRlsConnection(env.authPool, "auth_lookup_user")).resolves.toEqual({
      roleName: "auth_lookup_user",
    });
    await expect(assertNonBypassRlsConnection(env.ownerPool)).rejects.toThrow(
      /SUPERUSER and BYPASSRLS bypass FORCE ROW LEVEL SECURITY/,
    );
  });

  it("isolates GD2b identity/workspace tables across tenants and enforces append-only audit_logs & auth_lookup least privilege", async () => {
    const uA = randomUUID();
    const uB = randomUUID();
    await env.authPool.query(
      `INSERT INTO users (id, email, password_hash, display_name)
       VALUES ($1, 'iso-a@example.com', '$argon2id$stub', 'User A'),
              ($2, 'iso-b@example.com', '$argon2id$stub', 'User B')`,
      [uA, uB],
    );

    const invAId = randomUUID();
    const sessAId = randomUUID();
    await withTenantTx(env.appPool, wsA, async ({ db }) => {
      await db.insert(workspaceMemberships).values({
        id: randomUUID(),
        workspaceId: wsA,
        userId: uA,
        role: "OWNER",
      });
      await db.insert(workspaceInvites).values({
        id: invAId,
        workspaceId: wsA,
        role: "GUEST",
        tokenHash: `hash-${invAId}`,
        createdBy: uA,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await db.insert(refreshSessions).values({
        id: sessAId,
        workspaceId: wsA,
        userId: uA,
        tokenFamilyId: randomUUID(),
        tokenHash: `sess-${sessAId}`,
        expiresAt: new Date(Date.now() + 3600_000),
      });
      await db.insert(guestResourceGrants).values({
        workspaceId: wsA,
        userId: uB,
        resourceType: "CHANNEL",
        resourceId: chA,
        grantedBy: uA,
      });
      await db.insert(auditLogs).values({
        workspaceId: wsA,
        actorUserId: uA,
        action: "ISOLATION_TEST",
        resourceType: "workspace",
        resourceId: wsA,
      });
      const msgIdForCollab = randomUUID();
      const msgCreatedAt = new Date();
      await db.insert(messages).values({
        id: msgIdForCollab,
        workspaceId: wsA,
        channelId: chA,
        seq: 7777,
        clientMessageId: randomUUID(),
        senderId: uA,
        content: "Isolation collab message",
        createdAt: msgCreatedAt,
      });

      await db.insert(messageIdempotencyKeys).values({
        workspaceId: wsA,
        channelId: chA,
        senderId: uA,
        clientMessageId: randomUUID(),
        messageId: msgIdForCollab,
        seq: 7777,
      });
      await db.insert(messageReactions).values({
        workspaceId: wsA,
        channelId: chA,
        messageId: msgIdForCollab,
        messageCreatedAt: msgCreatedAt,
        userId: uA,
        emoji: "👍",
      });
      await db.insert(messageMentions).values({
        workspaceId: wsA,
        channelId: chA,
        messageId: msgIdForCollab,
        messageCreatedAt: msgCreatedAt,
        mentionedUserId: uA,
        seq: 7777,
      });
      await db.insert(readCursors).values({
        workspaceId: wsA,
        channelId: chA,
        userId: uA,
        lastReadSeq: 1,
        isMuted: false,
      });
    });

    // Workspace B không đọc hay sửa được bất kỳ bảng GD2b/GD3a/GD3b nào của Workspace A
    await withTenantTx(env.appPool, wsB, async ({ db }) => {
      expect(
        await db
          .select()
          .from(workspaceMemberships)
          .where(eq(workspaceMemberships.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(workspaceInvites).where(eq(workspaceInvites.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(refreshSessions).where(eq(refreshSessions.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(guestResourceGrants).where(eq(guestResourceGrants.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(await db.select().from(auditLogs).where(eq(auditLogs.workspaceId, wsA))).toHaveLength(
        0,
      );
      expect(
        await db
          .select()
          .from(messageIdempotencyKeys)
          .where(eq(messageIdempotencyKeys.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(messageReactions).where(eq(messageReactions.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(messageMentions).where(eq(messageMentions.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(readCursors).where(eq(readCursors.workspaceId, wsA)),
      ).toHaveLength(0);
    });

    // audit_logs bất biến với app_rls_user: cấm UPDATE/DELETE
    await expect(
      withTenantTx(env.appPool, wsA, async ({ client }) => {
        await client.query(`UPDATE audit_logs SET action = 'TAMPERED' WHERE workspace_id = $1`, [
          wsA,
        ]);
      }),
    ).rejects.toThrow(/permission denied/);
    await expect(
      withTenantTx(env.appPool, wsA, async ({ client }) => {
        await client.query(`DELETE FROM audit_logs WHERE workspace_id = $1`, [wsA]);
      }),
    ).rejects.toThrow(/permission denied/);

    // auth_lookup_user không được đọc bảng nghiệp vụ hoặc sửa password_hash
    await expect(env.authPool.query(`SELECT id FROM messages`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.authPool.query(`SELECT id FROM channels`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      env.authPool.query(`SELECT resource_id FROM guest_resource_grants`),
    ).rejects.toThrow(/permission denied/);
    await expect(
      env.authPool.query(`UPDATE users SET password_hash = 'tampered' WHERE id = $1`, [uA]),
    ).rejects.toThrow(/permission denied/);
    await expect(env.authPool.query(`SELECT password_hash FROM users`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.authPool.query(`SELECT * FROM users`)).rejects.toThrow(/permission denied/);

    // Kiểm chứng GRANT theo cột trực tiếp qua pg_catalog (chỉ đúng tập cột được phép cho auth_lookup_user)
    const colPrivs = await env.ownerPool.query<{ relname: string; attname: string }>(
      `SELECT c.relname, a.attname
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
       WHERE n.nspname = 'public'
         AND c.relname IN ('users', 'workspace_invites', 'workspace_memberships', 'refresh_sessions')
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND pg_catalog.has_column_privilege('auth_lookup_user', c.oid, a.attnum, 'SELECT')
       ORDER BY c.relname, a.attname`,
    );
    const byTable = new Map<string, string[]>();
    for (const row of colPrivs.rows) {
      const list = byTable.get(row.relname) ?? [];
      list.push(row.attname);
      byTable.set(row.relname, list);
    }
    expect(byTable.get("users")).toEqual([
      "display_name",
      "email",
      "failed_login_attempts",
      "id",
      "status",
    ]);
    expect(byTable.get("workspace_invites")).toEqual([
      "accepted_at",
      "expires_at",
      "id",
      "token_hash",
      "workspace_id",
    ]);
    expect(byTable.get("workspace_memberships")).toEqual([
      "id",
      "role",
      "status",
      "user_id",
      "workspace_id",
    ]);
    expect(byTable.get("refresh_sessions")).toEqual([
      "expires_at",
      "id",
      "revoked_at",
      "token_family_id",
      "token_hash",
      "user_id",
      "workspace_id",
    ]);

    // Kiểm tra owner của hàm auth_verify_user_lookup không phải superuser
    const fnRes = await env.ownerPool.query<{ rolname: string; rolsuper: boolean }>(
      `SELECT r.rolname, r.rolsuper
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
       WHERE p.proname = 'auth_verify_user_lookup'`,
    );
    expect(fnRes.rows[0]).toEqual({ rolname: "nexushub_schema_owner", rolsuper: false });
  });

  it("isolates GD4a collab doc tables across tenants and enforces column-level worker least privilege", async () => {
    const docA = randomUUID();
    const docOwnerA = randomUUID();
    await env.ownerPool.query(
      `INSERT INTO users (id, email, password_hash, display_name) VALUES ($1, $2, 'hash-placeholder', 'Doc Tenant Owner')`,
      [docOwnerA, `doc-owner-${docOwnerA}@acme.local`],
    );

    await withTenantTx(env.appPool, wsA, async ({ db }) => {
      await db.insert(documents).values({
        id: docA,
        workspaceId: wsA,
        title: "Secret Workspace A Doc",
        ownerId: docOwnerA,
        aclMode: "RESTRICTED",
        defaultRole: "VIEWER",
      });
      await db.insert(docAcls).values({
        workspaceId: wsA,
        documentId: docA,
        userId: docOwnerA,
        role: "OWNER",
        grantedBy: docOwnerA,
      });
      await db.insert(docYjsUpdates).values({
        workspaceId: wsA,
        documentId: docA,
        updateBlob: Buffer.from([1, 2, 3]),
        createdBy: docOwnerA,
      });
      await db.insert(docSnapshots).values({
        workspaceId: wsA,
        documentId: docA,
        snapshotVersion: 1,
        mergedUpdateCount: 1,
        stateBlob: Buffer.from([4, 5, 6]),
        plainTextExtract: "Workspace A secret content",
      });
      await db.insert(docNamedVersions).values({
        workspaceId: wsA,
        documentId: docA,
        name: "v1.0-secret",
        stateBlob: Buffer.from([4, 5, 6]),
        createdBy: docOwnerA,
      });
    });

    // Tenant B hoàn toàn không thấy dữ liệu 5 bảng tài liệu của Tenant A
    await withTenantTx(env.appPool, wsB, async ({ db }) => {
      expect(await db.select().from(documents).where(eq(documents.workspaceId, wsA))).toHaveLength(
        0,
      );
      expect(await db.select().from(docAcls).where(eq(docAcls.workspaceId, wsA))).toHaveLength(0);
      expect(
        await db.select().from(docYjsUpdates).where(eq(docYjsUpdates.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(docSnapshots).where(eq(docSnapshots.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(docNamedVersions).where(eq(docNamedVersions.workspaceId, wsA)),
      ).toHaveLength(0);
    });

    // worker_system_user bị cấm đọc doc_acls/doc_named_versions và cấm sửa title trên documents
    await expect(env.workerPool.query(`SELECT * FROM doc_acls LIMIT 1`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.workerPool.query(`SELECT * FROM doc_named_versions LIMIT 1`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      withTenantTx(env.workerPool, wsA, async ({ client }) => {
        await client.query(`UPDATE documents SET title = 'Hacked' WHERE id = $1`, [docA]);
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it("isolates GD4b wiki tables across tenants, enforces worker column least privilege on wiki_pages, and rejects orphaned published owners at DB", async () => {
    const wikiOwnerA = randomUUID();
    const spaceA = randomUUID();
    const pageDoc1 = randomUUID();
    const pageDoc2 = randomUUID();
    await env.ownerPool.query(
      `INSERT INTO users (id, email, password_hash, display_name) VALUES ($1, $2, 'hash-placeholder', 'Wiki Owner A')`,
      [wikiOwnerA, `wiki-owner-${wikiOwnerA}@acme.local`],
    );

    const now = new Date();
    const duePast = new Date(now.getTime() - 3600_000);
    await withTenantTx(env.appPool, wsA, async ({ db }) => {
      await db.insert(workspaceMemberships).values({
        id: randomUUID(),
        workspaceId: wsA,
        userId: wikiOwnerA,
        role: "OWNER",
        status: "ACTIVE",
      });
      await db.insert(wikiSpaces).values({
        id: spaceA,
        workspaceId: wsA,
        slug: "eng-handbook",
        name: "Engineering Handbook",
        aclMode: "RESTRICTED",
        verifyIntervalDays: 30,
        createdBy: wikiOwnerA,
      });
      await db.insert(wikiSpaceMembers).values({
        workspaceId: wsA,
        spaceId: spaceA,
        userId: wikiOwnerA,
        role: "ADMIN",
        grantedBy: wikiOwnerA,
      });
      await db.insert(documents).values([
        {
          id: pageDoc1,
          workspaceId: wsA,
          title: "Wiki Root A",
          type: "WIKI_PAGE",
          ownerId: wikiOwnerA,
          aclMode: "INHERIT_SPACE",
          defaultRole: "EDITOR",
        },
        {
          id: pageDoc2,
          workspaceId: wsA,
          title: "Wiki Child A",
          type: "WIKI_PAGE",
          ownerId: wikiOwnerA,
          aclMode: "INHERIT_SPACE",
          defaultRole: "EDITOR",
        },
      ]);
      await db.insert(wikiPages).values([
        {
          documentId: pageDoc1,
          workspaceId: wsA,
          spaceId: spaceA,
          parentDocumentId: null,
          sortOrder: 0,
          status: "PUBLISHED",
          publishedAt: now,
          verifiedAt: duePast,
          verifiedBy: wikiOwnerA,
          verifyDueAt: duePast,
          isStale: false,
        },
        {
          documentId: pageDoc2,
          workspaceId: wsA,
          spaceId: spaceA,
          parentDocumentId: pageDoc1,
          sortOrder: 1,
          status: "DRAFT",
        },
      ]);
      await db.insert(wikiPageLinks).values({
        workspaceId: wsA,
        sourceDocumentId: pageDoc2,
        targetDocumentId: pageDoc1,
      });
    });

    // Tenant B hoàn toàn bị chặn đọc dữ liệu wiki của Tenant A
    await withTenantTx(env.appPool, wsB, async ({ db }) => {
      expect(
        await db.select().from(wikiSpaces).where(eq(wikiSpaces.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(
        await db.select().from(wikiSpaceMembers).where(eq(wikiSpaceMembers.workspaceId, wsA)),
      ).toHaveLength(0);
      expect(await db.select().from(wikiPages).where(eq(wikiPages.workspaceId, wsA))).toHaveLength(
        0,
      );
      expect(
        await db.select().from(wikiPageLinks).where(eq(wikiPageLinks.workspaceId, wsA)),
      ).toHaveLength(0);
    });

    // DB trigger cấm thu hồi/vô hiệu hoá member nếu vẫn đang sở hữu trang wiki PUBLISHED
    await expect(
      withTenantTx(env.appPool, wsA, async ({ client }) => {
        await client.query(
          `UPDATE workspace_memberships SET status = 'DISABLED' WHERE workspace_id = $1 AND user_id = $2`,
          [wsA, wikiOwnerA],
        );
      }),
    ).rejects.toThrow(/CANNOT_REVOKE_OWNER_OF_PUBLISHED_WIKI_PAGES/);

    // DB trigger chống vòng lặp cha-con (pageDoc1 -> pageDoc2 đã tồn tại, gán ngược lại bị từ chối)
    await expect(
      withTenantTx(env.appPool, wsA, async ({ client }) => {
        await client.query(`UPDATE wiki_pages SET parent_document_id = $2 WHERE document_id = $1`, [
          pageDoc1,
          pageDoc2,
        ]);
      }),
    ).rejects.toThrow(/WIKI_PARENT_CYCLE_DETECTED/);

    // worker_system_user bị cấm đọc wiki_spaces/wiki_space_members/wiki_page_links hoặc SELECT * FROM wiki_pages
    await expect(env.workerPool.query(`SELECT * FROM wiki_spaces LIMIT 1`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.workerPool.query(`SELECT * FROM wiki_page_links LIMIT 1`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(env.workerPool.query(`SELECT * FROM wiki_pages LIMIT 1`)).rejects.toThrow(
      /permission denied/,
    );

    // Worker được phép UPDATE is_stale trên các trang PUBLISHED quá hạn (ẩn hoàn toàn DRAFT)
    const staleRes = await env.workerPool.query<{ document_id: string }>(
      `UPDATE wiki_pages SET is_stale = TRUE, updated_at = now()
       WHERE status = 'PUBLISHED' AND is_stale = FALSE AND verify_due_at <= now()
       RETURNING document_id`,
    );
    expect(staleRes.rows.map((r) => r.document_id)).toContain(pageDoc1);
  });
});
