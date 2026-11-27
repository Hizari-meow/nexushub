import { z } from "zod";

/** Hằng số ngưỡng kênh lớn thống nhất toàn hệ thống (ADR-0006, F-13) */
export const LARGE_CHANNEL_THRESHOLD = 300;

/** Giới hạn quy mô đã chốt theo Phương án b (PRD v0.3.0) */
export const MAX_WORKSPACE_MEMBERS = 5000;
export const MAX_CHANNEL_MEMBERS = 5000;

/** Thời gian sống phiên & giao thức Realtime */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const WS_TICKET_TTL_SECONDS = 30;
export const WS_HEARTBEAT_INTERVAL_MS = 25_000;
export const YJS_BATCH_DEBOUNCE_MS = 400;

export const WorkspaceRoleSchema = z.enum(["OWNER", "ADMIN", "MEMBER", "GUEST"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;

export const ChannelTypeSchema = z.enum(["PUBLIC", "PRIVATE", "DM"]);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export const UuidSchema = z.string().uuid();

export const WsEnvelopeSchema = z.object({
  v: z.literal(1),
  type: z.string().min(1),
  id: z.string().uuid(),
  ts: z.string().datetime(),
  traceId: z.string().min(1).optional(),
  payload: z.record(z.string(), z.unknown()),
});
export type WsEnvelope = z.infer<typeof WsEnvelopeSchema>;

export const ErrorCode = {
  UNAUTHORIZED: "UNAUTHORIZED",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  TENANT_CONTEXT_MISSING: "TENANT_CONTEXT_MISSING",
  CHANNEL_MEMBER_LIMIT_EXCEEDED: "CHANNEL_MEMBER_LIMIT_EXCEEDED",
  RATE_LIMITED: "RATE_LIMITED",
} as const;

export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];
