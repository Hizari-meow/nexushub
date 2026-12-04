export interface ChatReactionSummary {
  emoji: string;
  count: number;
  userIds: string[];
}

export interface ChatMessageItem {
  id: string;
  workspaceId: string;
  channelId: string;
  seq: number;
  clientMessageId: string;
  senderId: string;
  senderDisplayName: string;
  content: string;
  parentMessageId?: string | null;
  alsoSendToChannel?: boolean;
  replyCount?: number;
  mentionChannel?: boolean;
  mentionedUserIds?: string[];
  reactions?: ChatReactionSummary[];
  editedAt?: string | null;
  editVersion?: number;
  reactionVersion?: number;
  deletedAt?: string | null;
  createdAt: string;
}

export interface UnreadChannelSummaryItem {
  channelId: string;
  name: string;
  type: "PUBLIC" | "PRIVATE" | "DM";
  lastSeq: number;
  lastReadSeq: number;
  isMuted: boolean;
  unreadCount: number;
  mentionCount: number;
}

export interface ReorderPushResult {
  inserted: boolean;
  /** Nếu phát hiện lỗ hổng seq (hoặc heartbeat cao hơn), cần gọi API bù tin `afterSeq` */
  gapAfterSeq: number | null;
}

function applyEditToItem(
  msg: ChatMessageItem,
  content: string,
  editedAt: string,
  editVersion?: number,
): ChatMessageItem {
  // Bất biến (b): tin đã xoá luôn thắng mọi sự kiện sửa đến sau
  if (msg.deletedAt) return msg;

  // Bất biến (a): ưu tiên so sánh editVersion tăng dần; fallback ISO timestamp nếu thiếu version
  if (typeof editVersion === "number") {
    const curVer = msg.editVersion ?? 0;
    if (editVersion <= curVer) return msg;
    return { ...msg, content, editedAt, editVersion };
  }
  if (msg.editedAt && msg.editedAt > editedAt) return msg;
  return { ...msg, content, editedAt };
}

function applyDeleteToItem(msg: ChatMessageItem, deletedAt: string): ChatMessageItem {
  return {
    ...msg,
    content: "",
    deletedAt,
  };
}

function applyReactionToItem(
  msg: ChatMessageItem,
  emoji: string,
  userId: string,
  added: boolean,
  reactionVersion?: number,
): ChatMessageItem {
  const current = msg.reactions
    ? msg.reactions.map((r) => ({ ...r, userIds: [...r.userIds] }))
    : [];
  const idx = current.findIndex((r) => r.emoji === emoji);
  if (added) {
    if (idx === -1) {
      current.push({ emoji, count: 1, userIds: [userId] });
    } else if (!current[idx]!.userIds.includes(userId)) {
      current[idx]!.userIds.push(userId);
      current[idx]!.count = current[idx]!.userIds.length;
    }
  } else if (idx !== -1) {
    current[idx]!.userIds = current[idx]!.userIds.filter((id) => id !== userId);
    current[idx]!.count = current[idx]!.userIds.length;
    if (current[idx]!.count === 0) {
      current.splice(idx, 1);
    }
  }
  const nextVer =
    typeof reactionVersion === "number"
      ? Math.max(msg.reactionVersion ?? 0, reactionVersion)
      : msg.reactionVersion;
  return {
    ...msg,
    reactions: current,
    ...(nextVer !== undefined ? { reactionVersion: nextVer } : {}),
  };
}

/**
 * Giới hạn mặc định số tin nhắn giữ trong RAM cho mỗi kênh (`RSK-026`):
 * đủ cho lịch sử vừa mở + live streaming dài mà không phình DOM/Map vô hạn.
 */
export const DEFAULT_MAX_BUFFER_MESSAGES = 500;

/**
 * Trần cứng khi người dùng chủ động bấm "Tải thêm tin cũ" (`handleLoadOlder`):
 * cho phép mở rộng cửa sổ tạm thời nhưng vẫn chặn tăng bộ nhớ tuyến tính vô hạn.
 */
export const MAX_EXPANDED_BUFFER_MESSAGES = 2_000;

export interface ChannelBufferStats {
  size: number;
  windowLimit: number;
  evictedFloorSeq: number;
  evictedCount: number;
  pendingMutationKeys: number;
  deletedSeqCount: number;
  editVersionCount: number;
  reactionVersionCount: number;
}

/**
 * Bộ đệm sắp xếp & khử trùng tin nhắn phía client theo `seq` (ADR-0006 §3.2 & GĐ3b/GĐ3c):
 * - Khử trùng theo `seq` dù server/gateway gửi lặp lại.
 * - Sắp xếp tăng dần theo `seq` kể cả khi các frame đến lệch thứ tự.
 * - Phát hiện lỗ hổng `seq` để kích hoạt bù `afterSeq`.
 * - Đảm bảo thứ tự đơn điệu cho edit (`editVersion`), deleted luôn thắng edit, và reaction (`reactionVersion` theo `(seq, userId, emoji)`).
 * - Giới hạn cửa sổ bộ nhớ trượt (`DEFAULT_MAX_BUFFER_MESSAGES` / `MAX_EXPANDED_BUFFER_MESSAGES`) và xả Map/Set phụ cho `seq <= evictedFloorSeq` (`RSK-026`).
 */
export interface PrependHistoryResult {
  retainedOlder: boolean;
  cappedAtMax: boolean;
}

export class ChannelReorderBuffer {
  private readonly bySeq = new Map<number, ChatMessageItem>();
  private readonly pendingMutations = new Map<
    number,
    Array<(msg: ChatMessageItem) => ChatMessageItem>
  >();
  private readonly deletedSeqs = new Set<number>();
  private readonly maxEditVersionBySeq = new Map<number, number>();
  private readonly reactionKeyVersions = new Map<string, number>();
  private ordered: ChatMessageItem[] = [];
  private maxObservedSeq = 0;
  private windowLimit: number;
  private evictedFloorSeq = 0;
  private evictedCount = 0;

  constructor(maxMessages: number = DEFAULT_MAX_BUFFER_MESSAGES) {
    if (
      maxMessages !== Number.POSITIVE_INFINITY &&
      (!Number.isInteger(maxMessages) || maxMessages < 1)
    ) {
      throw new Error(`Invalid maxMessages for ChannelReorderBuffer: ${maxMessages}`);
    }
    this.windowLimit = maxMessages;
  }

  private applyWithPending(raw: ChatMessageItem): ChatMessageItem {
    let updated = raw;
    if (updated.deletedAt) {
      this.deletedSeqs.add(updated.seq);
      updated = { ...updated, content: "" };
    }
    if (typeof updated.editVersion === "number") {
      const prevVer = this.maxEditVersionBySeq.get(updated.seq) ?? 0;
      if (updated.editVersion > prevVer) {
        this.maxEditVersionBySeq.set(updated.seq, updated.editVersion);
      }
    }

    const queued = this.pendingMutations.get(updated.seq);
    if (queued && queued.length > 0) {
      for (const fn of queued) {
        updated = fn(updated);
      }
      this.pendingMutations.delete(updated.seq);
    }

    if (this.deletedSeqs.has(updated.seq)) {
      updated = applyDeleteToItem(updated, updated.deletedAt ?? new Date().toISOString());
    }
    return updated;
  }

  private mergeIncoming(existing: ChatMessageItem, incoming: ChatMessageItem): ChatMessageItem {
    if (existing.deletedAt || incoming.deletedAt) {
      return {
        ...existing,
        ...incoming,
        content: "",
        deletedAt: existing.deletedAt ?? incoming.deletedAt ?? new Date().toISOString(),
        editVersion: Math.max(existing.editVersion ?? 0, incoming.editVersion ?? 0),
        reactionVersion: Math.max(existing.reactionVersion ?? 0, incoming.reactionVersion ?? 0),
      };
    }
    const exVer = existing.editVersion ?? 0;
    const inVer = incoming.editVersion ?? 0;
    const newerContent =
      inVer > exVer
        ? { content: incoming.content, editedAt: incoming.editedAt, editVersion: inVer }
        : inVer < exVer
          ? { content: existing.content, editedAt: existing.editedAt, editVersion: exVer }
          : (incoming.editedAt ?? "") > (existing.editedAt ?? "")
            ? { content: incoming.content, editedAt: incoming.editedAt, editVersion: inVer }
            : { content: existing.content, editedAt: existing.editedAt, editVersion: exVer };

    const useIncomingReactions = (incoming.reactionVersion ?? 0) >= (existing.reactionVersion ?? 0);
    return {
      ...existing,
      ...incoming,
      ...newerContent,
      reactions: useIncomingReactions ? incoming.reactions : existing.reactions,
      reactionVersion: Math.max(existing.reactionVersion ?? 0, incoming.reactionVersion ?? 0),
      replyCount: Math.max(existing.replyCount ?? 0, incoming.replyCount ?? 0),
    };
  }

  seed(messages: ChatMessageItem[]): void {
    for (const raw of messages) {
      if (!Number.isInteger(raw.seq) || raw.seq < 0 || raw.seq <= this.evictedFloorSeq) continue;
      const msg = this.applyWithPending(raw);
      const existing = this.bySeq.get(msg.seq);
      this.bySeq.set(msg.seq, existing ? this.mergeIncoming(existing, msg) : msg);
      if (msg.seq > this.maxObservedSeq) {
        this.maxObservedSeq = msg.seq;
      }
    }
    this.rebuildOrdered();
  }

  /**
   * Nạp lịch sử cũ hơn khi người dùng chủ động bấm "Tải thêm tin cũ":
   * mở rộng cửa sổ tối đa tới `MAX_EXPANDED_BUFFER_MESSAGES` và xả tiếp phần vượt trần nếu chạm ngưỡng.
   */
  prependHistory(messages: ChatMessageItem[]): PrependHistoryResult {
    const valid = messages.filter((raw) => Number.isInteger(raw.seq) && raw.seq >= 0);
    const alreadyCapped =
      this.windowLimit !== Number.POSITIVE_INFINITY &&
      this.ordered.length >= MAX_EXPANDED_BUFFER_MESSAGES;
    if (valid.length === 0) {
      return { retainedOlder: false, cappedAtMax: alreadyCapped && this.evictedFloorSeq > 0 };
    }
    if (alreadyCapped) {
      return { retainedOlder: false, cappedAtMax: true };
    }

    if (this.windowLimit !== Number.POSITIVE_INFINITY) {
      const target = Math.min(
        MAX_EXPANDED_BUFFER_MESSAGES,
        Math.max(this.windowLimit, this.ordered.length + valid.length),
      );
      this.windowLimit = Math.max(this.windowLimit, target);
    }

    let minBatchSeq = Number.POSITIVE_INFINITY;
    for (const raw of valid) {
      if (raw.seq < minBatchSeq) minBatchSeq = raw.seq;
    }
    if (Number.isFinite(minBatchSeq) && minBatchSeq <= this.evictedFloorSeq) {
      this.evictedFloorSeq = Math.max(0, minBatchSeq - 1);
    }

    for (const raw of valid) {
      const msg = this.applyWithPending(raw);
      const existing = this.bySeq.get(msg.seq);
      this.bySeq.set(msg.seq, existing ? this.mergeIncoming(existing, msg) : msg);
      if (msg.seq > this.maxObservedSeq) {
        this.maxObservedSeq = msg.seq;
      }
    }
    this.rebuildOrdered();

    const cappedAtMax =
      this.windowLimit !== Number.POSITIVE_INFINITY &&
      this.ordered.length >= MAX_EXPANDED_BUFFER_MESSAGES &&
      this.evictedFloorSeq > 0;
    const retainedOlder = Number.isFinite(minBatchSeq) && this.getOldestSeq() <= minBatchSeq;
    return { retainedOlder, cappedAtMax };
  }

  push(raw: ChatMessageItem): ReorderPushResult {
    if (!Number.isInteger(raw.seq) || raw.seq < 0 || raw.seq <= this.evictedFloorSeq) {
      return { inserted: false, gapAfterSeq: this.detectGap() };
    }
    const existing = this.bySeq.get(raw.seq);
    if (existing) {
      const merged = this.mergeIncoming(existing, this.applyWithPending(raw));
      this.bySeq.set(raw.seq, merged);
      this.rebuildOrdered();
      return { inserted: false, gapAfterSeq: this.detectGap() };
    }
    const msg = this.applyWithPending(raw);
    this.bySeq.set(msg.seq, msg);
    if (msg.seq > this.maxObservedSeq) {
      this.maxObservedSeq = msg.seq;
    }
    this.rebuildOrdered();
    return { inserted: true, gapAfterSeq: this.detectGap() };
  }

  applyEdit(seq: number, content: string, editedAt: string, editVersion?: number): void {
    if (seq <= this.evictedFloorSeq) return;
    // Tin đã xoá luôn thắng mọi sự kiện sửa đến sau
    if (this.deletedSeqs.has(seq)) return;

    if (typeof editVersion === "number") {
      const seenVer = this.maxEditVersionBySeq.get(seq) ?? 0;
      if (editVersion <= seenVer) return;
      this.maxEditVersionBySeq.set(seq, editVersion);
    }

    const existing = this.bySeq.get(seq);
    if (existing) {
      this.bySeq.set(seq, applyEditToItem(existing, content, editedAt, editVersion));
      this.rebuildOrdered();
      return;
    }
    const list = this.pendingMutations.get(seq) ?? [];
    list.push((msg) => applyEditToItem(msg, content, editedAt, editVersion));
    this.pendingMutations.set(seq, list);
  }

  applyDelete(seq: number, deletedAt: string): void {
    if (seq <= this.evictedFloorSeq) return;
    this.deletedSeqs.add(seq);
    const existing = this.bySeq.get(seq);
    if (existing) {
      this.bySeq.set(seq, applyDeleteToItem(existing, deletedAt));
      this.rebuildOrdered();
      return;
    }
    const list = this.pendingMutations.get(seq) ?? [];
    list.push((msg) => applyDeleteToItem(msg, deletedAt));
    this.pendingMutations.set(seq, list);
  }

  applyReaction(
    seq: number,
    emoji: string,
    userId: string,
    added: boolean,
    reactionVersion?: number,
  ): void {
    if (seq <= this.evictedFloorSeq) return;
    if (this.deletedSeqs.has(seq)) return;

    if (typeof reactionVersion === "number") {
      const rKey = `${seq}:${userId}:${emoji}`;
      const seenVer = this.reactionKeyVersions.get(rKey) ?? 0;
      if (reactionVersion <= seenVer) return;
      this.reactionKeyVersions.set(rKey, reactionVersion);
    }

    const existing = this.bySeq.get(seq);
    if (existing) {
      if (existing.deletedAt) return;
      this.bySeq.set(seq, applyReactionToItem(existing, emoji, userId, added, reactionVersion));
      this.rebuildOrdered();
      return;
    }
    const list = this.pendingMutations.get(seq) ?? [];
    list.push((msg) => applyReactionToItem(msg, emoji, userId, added, reactionVersion));
    this.pendingMutations.set(seq, list);
  }

  incrementReplyCount(parentMessageId: string): void {
    for (const [seq, msg] of this.bySeq.entries()) {
      if (msg.id === parentMessageId) {
        this.bySeq.set(seq, { ...msg, replyCount: (msg.replyCount ?? 0) + 1 });
        this.rebuildOrdered();
        break;
      }
    }
  }

  observeServerLastSeq(serverLastSeq: number): number | null {
    if (serverLastSeq > this.maxObservedSeq) {
      const safeAfter = this.getHighestContiguousSeq();
      this.maxObservedSeq = serverLastSeq;
      return safeAfter;
    }
    return this.detectGap();
  }

  /**
   * Trả về chuỗi seq liên tục cao nhất đã nhận đủ (không có lỗ hổng ở giữa).
   */
  getHighestContiguousSeq(): number {
    if (this.ordered.length === 0) return 0;
    let cursor = this.ordered[0]!.seq;
    for (let i = 1; i < this.ordered.length; i++) {
      const nextSeq = this.ordered[i]!.seq;
      if (nextSeq !== cursor + 1) {
        return cursor;
      }
      cursor = nextSeq;
    }
    return cursor;
  }

  getLatestSeq(): number {
    if (this.ordered.length === 0) return 0;
    return this.ordered[this.ordered.length - 1]!.seq;
  }

  getOldestSeq(): number {
    if (this.ordered.length === 0) return 0;
    return this.ordered[0]!.seq;
  }

  getEvictedFloorSeq(): number {
    return this.evictedFloorSeq;
  }

  getEvictedCount(): number {
    return this.evictedCount;
  }

  getBufferStats(): ChannelBufferStats {
    return {
      size: this.ordered.length,
      windowLimit: this.windowLimit,
      evictedFloorSeq: this.evictedFloorSeq,
      evictedCount: this.evictedCount,
      pendingMutationKeys: this.pendingMutations.size,
      deletedSeqCount: this.deletedSeqs.size,
      editVersionCount: this.maxEditVersionBySeq.size,
      reactionVersionCount: this.reactionKeyVersions.size,
    };
  }

  getMessages(): ChatMessageItem[] {
    return this.ordered;
  }

  private detectGap(): number | null {
    if (this.ordered.length === 0) {
      return this.maxObservedSeq > 0 ? 0 : null;
    }
    const contiguous = this.getHighestContiguousSeq();
    const latest = this.getLatestSeq();
    if (contiguous < latest || this.maxObservedSeq > latest) {
      return contiguous;
    }
    return null;
  }

  private rebuildOrdered(): void {
    this.ordered = Array.from(this.bySeq.values()).sort((a, b) => a.seq - b.seq);
    this.evictOverflow();
  }

  private evictOverflow(): void {
    if (this.ordered.length <= this.windowLimit) return;
    const excess = this.ordered.length - this.windowLimit;
    for (let i = 0; i < excess; i++) {
      const removed = this.ordered[i]!;
      this.bySeq.delete(removed.seq);
      if (removed.seq > this.evictedFloorSeq) {
        this.evictedFloorSeq = removed.seq;
      }
      this.evictedCount += 1;
    }
    this.ordered = this.ordered.slice(excess);

    // Xả các Map/Set phụ của mọi seq <= evictedFloorSeq để tránh rò rỉ bộ nhớ theo thời gian
    for (const seq of this.deletedSeqs) {
      if (seq <= this.evictedFloorSeq) this.deletedSeqs.delete(seq);
    }
    for (const seq of this.maxEditVersionBySeq.keys()) {
      if (seq <= this.evictedFloorSeq) this.maxEditVersionBySeq.delete(seq);
    }
    for (const seq of this.pendingMutations.keys()) {
      if (seq <= this.evictedFloorSeq) this.pendingMutations.delete(seq);
    }
    for (const rKey of this.reactionKeyVersions.keys()) {
      const sep = rKey.indexOf(":");
      const seq = Number(sep === -1 ? rKey : rKey.slice(0, sep));
      if (!Number.isNaN(seq) && seq <= this.evictedFloorSeq) {
        this.reactionKeyVersions.delete(rKey);
      }
    }
  }
}
