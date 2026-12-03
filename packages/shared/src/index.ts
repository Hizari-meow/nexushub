import { z } from "zod";

/** Hằng số ngưỡng kênh lớn thống nhất toàn hệ thống (ADR-0006, F-13) */
export const LARGE_CHANNEL_THRESHOLD = 300;

/** Giới hạn quy mô đã chốt theo Phương án b (PRD v0.3.0) */
export const MAX_WORKSPACE_MEMBERS = 5000;
export const MAX_CHANNEL_MEMBERS = 5000;

/** Thời gian sống phiên & giao thức Realtime */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
export const WS_TICKET_TTL_SECONDS = 30;
export const WS_HEARTBEAT_INTERVAL_MS = 25_000;
export const YJS_BATCH_DEBOUNCE_MS = 400;
export const MAX_YJS_FRAME_BYTES = 256 * 1024;
export const MAX_DOC_STATE_BYTES = 5 * 1024 * 1024;
export const MAX_AWARENESS_FRAME_BYTES = 4 * 1024;
export const AWARENESS_RATE_LIMIT_MAX = 30;
export const AWARENESS_RATE_LIMIT_WINDOW_SEC = 5;
export const DOC_RATE_LIMIT_MAX = 240;
export const DOC_RATE_LIMIT_WINDOW_SEC = 5;
export const MAX_DOC_ROOMS_PER_GATEWAY = 1000;
export const DOC_ROOM_IDLE_TTL_MS = 5 * 60 * 1000;

export const DocRoleSchema = z.enum(["OWNER", "EDITOR", "COMMENTER", "VIEWER", "NONE"]);
export type DocRole = z.infer<typeof DocRoleSchema>;

export const DocAclModeSchema = z.enum(["WORKSPACE", "RESTRICTED", "INHERIT_SPACE"]);
export type DocAclMode = z.infer<typeof DocAclModeSchema>;

export const CreateDocumentSchema = z.object({
  title: z.string().trim().min(1).max(160),
  aclMode: z.enum(["WORKSPACE", "RESTRICTED"]).default("WORKSPACE"),
  defaultRole: z.enum(["EDITOR", "COMMENTER", "VIEWER"]).default("EDITOR"),
});
export type CreateDocumentInput = z.infer<typeof CreateDocumentSchema>;

export const SetDocAclSchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(["OWNER", "EDITOR", "COMMENTER", "VIEWER", "NONE"]),
});
export type SetDocAclInput = z.infer<typeof SetDocAclSchema>;

export const UpdateDocSettingsSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  aclMode: z.enum(["WORKSPACE", "RESTRICTED"]).optional(),
  defaultRole: z.enum(["EDITOR", "COMMENTER", "VIEWER"]).optional(),
});
export type UpdateDocSettingsInput = z.infer<typeof UpdateDocSettingsSchema>;

export const CreateNamedVersionSchema = z.object({
  name: z.string().trim().min(1).max(120),
});
export type CreateNamedVersionInput = z.infer<typeof CreateNamedVersionSchema>;

export const WikiSpaceAclModeSchema = z.enum(["WORKSPACE", "RESTRICTED"]);
export type WikiSpaceAclMode = z.infer<typeof WikiSpaceAclModeSchema>;

export const WikiSpaceRoleSchema = z.enum(["ADMIN", "EDITOR", "VIEWER"]);
export type WikiSpaceRole = z.infer<typeof WikiSpaceRoleSchema>;

export const WikiPageStatusSchema = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);
export type WikiPageStatus = z.infer<typeof WikiPageStatusSchema>;

export const CreateWikiSpaceSchema = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]{2,48}$/)
    .optional(),
  description: z.string().trim().max(500).default(""),
  aclMode: WikiSpaceAclModeSchema.default("WORKSPACE"),
  verifyIntervalDays: z.number().int().min(1).max(3650).default(90),
});
export type CreateWikiSpaceInput = z.infer<typeof CreateWikiSpaceSchema>;

export const UpdateWikiSpaceSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  aclMode: WikiSpaceAclModeSchema.optional(),
  verifyIntervalDays: z.number().int().min(1).max(3650).optional(),
});
export type UpdateWikiSpaceInput = z.infer<typeof UpdateWikiSpaceSchema>;

export const SetWikiSpaceMemberSchema = z.object({
  userId: z.string().uuid(),
  role: WikiSpaceRoleSchema,
});
export type SetWikiSpaceMemberInput = z.infer<typeof SetWikiSpaceMemberSchema>;

export const CreateWikiPageSchema = z.object({
  spaceId: z.string().uuid(),
  title: z.string().trim().min(1).max(160),
  parentDocumentId: z.string().uuid().nullable().optional(),
  status: z.enum(["DRAFT", "PUBLISHED"]).default("DRAFT"),
  ownerId: z.string().uuid().optional(),
});
export type CreateWikiPageInput = z.infer<typeof CreateWikiPageSchema>;

export const MoveWikiPageSchema = z.object({
  parentDocumentId: z.string().uuid().nullable(),
  sortOrder: z.number().int().min(0).max(100_000).optional(),
  spaceId: z.string().uuid().optional(),
});
export type MoveWikiPageInput = z.infer<typeof MoveWikiPageSchema>;

export const UpdateWikiPageSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  ownerId: z.string().uuid().optional(),
  aclMode: z.enum(["INHERIT_SPACE", "RESTRICTED", "WORKSPACE"]).optional(),
  defaultRole: z.enum(["EDITOR", "COMMENTER", "VIEWER"]).optional(),
});
export type UpdateWikiPageInput = z.infer<typeof UpdateWikiPageSchema>;

export const TransferWikiOwnershipSchema = z.object({
  fromUserId: z.string().uuid(),
  toUserId: z.string().uuid(),
  pageIds: z.array(z.string().uuid()).max(1000).optional(),
});
export type TransferWikiOwnershipInput = z.infer<typeof TransferWikiOwnershipSchema>;

export const SetWikiLinksSchema = z.object({
  targetDocumentIds: z.array(z.string().uuid()).max(200),
});
export type SetWikiLinksInput = z.infer<typeof SetWikiLinksSchema>;

/** Chính sách mật khẩu theo SRS & NIST SP 800-63B: kiểm tra độ dài, KHÔNG bắt ký tự đặc biệt */
export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export const PasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Mật khẩu phải có ít nhất ${PASSWORD_MIN_LENGTH} ký tự`)
  .max(PASSWORD_MAX_LENGTH, `Mật khẩu tối đa ${PASSWORD_MAX_LENGTH} ký tự`);

export const RegisterSchema = z.object({
  email: z.string().trim().email().max(254),
  password: PasswordSchema,
  displayName: z.string().trim().min(1).max(80),
});
export type RegisterInput = z.infer<typeof RegisterSchema>;

export const LoginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});
export type LoginInput = z.infer<typeof LoginSchema>;

export const CreateWorkspaceSchema = z.object({
  name: z.string().trim().min(2).max(80),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]{3,48}$/)
    .optional(),
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceSchema>;

export const SelectWorkspaceSchema = z.object({
  workspaceId: z.string().uuid(),
});
export type SelectWorkspaceInput = z.infer<typeof SelectWorkspaceSchema>;

export const InviteRoleSchema = z.enum(["ADMIN", "MEMBER", "GUEST"]);
export type InviteRole = z.infer<typeof InviteRoleSchema>;

export const CreateInviteSchema = z.object({
  email: z.string().trim().email().max(254).optional(),
  role: InviteRoleSchema,
  expiresInHours: z.number().int().min(1).max(168).default(48),
  scopedResourceGrants: z
    .object({
      channelIds: z.array(z.string().uuid()).default([]),
      docIds: z.array(z.string().uuid()).default([]),
      wikiSpaceIds: z.array(z.string().uuid()).default([]),
    })
    .default({ channelIds: [], docIds: [], wikiSpaceIds: [] }),
});
export type CreateInviteInput = z.infer<typeof CreateInviteSchema>;

export const AcceptInviteSchema = z.object({
  token: z.string().min(16).max(256),
});
export type AcceptInviteInput = z.infer<typeof AcceptInviteSchema>;

export const WorkspaceRoleSchema = z.enum(["OWNER", "ADMIN", "MEMBER", "GUEST"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRoleSchema>;

export const ChannelTypeSchema = z.enum(["PUBLIC", "PRIVATE", "DM"]);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export const CreateChannelSchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z.enum(["PUBLIC", "PRIVATE"]).default("PUBLIC"),
});
export type CreateChannelInput = z.infer<typeof CreateChannelSchema>;

export const CreateDmSchema = z.object({
  targetUserId: z.string().uuid(),
});
export type CreateDmInput = z.infer<typeof CreateDmSchema>;

export const SendMessageSchema = z.object({
  content: z.string().trim().min(1).max(4000),
  clientMessageId: z.string().uuid(),
  parentMessageId: z.string().uuid().optional(),
  alsoSendToChannel: z.boolean().optional(),
  mentionedUserIds: z.array(z.string().uuid()).max(50).optional(),
  mentionChannel: z.boolean().optional(),
});
export type SendMessageInput = z.infer<typeof SendMessageSchema>;

export const EditMessageSchema = z.object({
  content: z.string().trim().min(1).max(4000),
});
export type EditMessageInput = z.infer<typeof EditMessageSchema>;

export const ToggleReactionSchema = z.object({
  emoji: z.string().trim().min(1).max(32),
});
export type ToggleReactionInput = z.infer<typeof ToggleReactionSchema>;

export const UpdateReadCursorSchema = z.object({
  lastReadSeq: z.number().int().min(0),
});
export type UpdateReadCursorInput = z.infer<typeof UpdateReadCursorSchema>;

export const MuteChannelSchema = z.object({
  isMuted: z.boolean(),
});
export type MuteChannelInput = z.infer<typeof MuteChannelSchema>;

export const ChannelMemberAddSchema = z.object({
  userId: z.string().uuid(),
});

export const WsChatSendPayloadSchema = z.object({
  channelId: z.string().uuid(),
  clientMessageId: z.string().uuid(),
  content: z.string().trim().min(1).max(4000),
  parentMessageId: z.string().uuid().optional(),
  alsoSendToChannel: z.boolean().optional(),
  mentionedUserIds: z.array(z.string().uuid()).max(50).optional(),
  mentionChannel: z.boolean().optional(),
});

export const WsChannelSubscribeSchema = z.object({
  channelId: z.string().uuid(),
  lastSeq: z.number().int().min(0).optional(),
});

export const OUTBOX_WAKEUP_CHANNEL = "outbox:wakeup";
export const OUTBOX_BACKUP_POLL_MS = 75;
export const PRESENCE_TTL_SECONDS = 45;
export const PRESENCE_DEBOUNCE_MS = 350;

export const WsChannelUnsubscribeSchema = z.object({
  channelId: z.string().uuid(),
});

export const WsPresenceChannelSchema = z.object({
  channelId: z.string().uuid(),
});

export * from "./chat-buffer.js";
export * from "./ws-watchdog.js";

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
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  ACCOUNT_LOCKED: "ACCOUNT_LOCKED",
  CSRF_INVALID: "CSRF_INVALID",
  INVITE_INVALID: "INVITE_INVALID",
  FORBIDDEN: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  TENANT_CONTEXT_MISSING: "TENANT_CONTEXT_MISSING",
  WORKSPACE_MEMBER_LIMIT_EXCEEDED: "WORKSPACE_MEMBER_LIMIT_EXCEEDED",
  CHANNEL_MEMBER_LIMIT_EXCEEDED: "CHANNEL_MEMBER_LIMIT_EXCEEDED",
  RATE_LIMITED: "RATE_LIMITED",
} as const;

export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

export {
  ALLOWED_DOC_ELEMENT_ATTRS,
  ALLOWED_DOC_TEXT_FORMAT_KEYS,
  ALLOWED_DOC_XML_NODE_NAMES,
  extractWikiLinkTargetIdsFromString,
  findUnsafeYjsUpdateReason,
  isAllowedDocLinkUrl,
  mergeUpdatesInChunks,
  sanitizePastedDocHtml,
  sanitizeRenderDocHref,
  type YjsDecodedStructLike,
} from "./doc-sanitize.js";
export * from "./seed-guard.js";
export * from "./prod-env.js";
export * from "./search-utils.js";
export * from "./search-vn-corpus.js";
export * from "./meili-client.js";
