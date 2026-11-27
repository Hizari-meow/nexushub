import { describe, expect, it } from "vitest";
import {
  LARGE_CHANNEL_THRESHOLD,
  MAX_CHANNEL_MEMBERS,
  MAX_WORKSPACE_MEMBERS,
  WorkspaceRoleSchema,
  WsEnvelopeSchema,
} from "./index.js";

describe("@nexushub/shared constants and schemas", () => {
  it("enforces Option b scale limits and unified large channel threshold", () => {
    expect(LARGE_CHANNEL_THRESHOLD).toBe(300);
    expect(MAX_WORKSPACE_MEMBERS).toBe(5000);
    expect(MAX_CHANNEL_MEMBERS).toBe(5000);
  });

  it("validates workspace roles and WS envelope", () => {
    expect(WorkspaceRoleSchema.parse("GUEST")).toBe("GUEST");
    expect(() => WorkspaceRoleSchema.parse("SUPERADMIN")).toThrow();

    const validEnvelope = WsEnvelopeSchema.parse({
      v: 1,
      type: "chat.send",
      id: "01936c8e-7b1a-7000-8000-000000000001",
      ts: "2026-11-27T08:15:00.123Z",
      payload: { channelId: "ch-1" },
    });
    expect(validEnvelope.v).toBe(1);
  });
});
