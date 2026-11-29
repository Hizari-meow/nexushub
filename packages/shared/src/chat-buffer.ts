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

function applyEditToItem(msg: ChatMessageItem, content: string, editedAt: string): ChatMessageItem {
  if (msg.deletedAt) return msg;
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
  return { ...msg, reactions: current };
}

/**
 * Bộ đệm sắp xếp & khử trùng tin nhắn phía client theo `seq` (ADR-0006 §3.2 & GĐ3b):
 * - Khử trùng theo `seq` dù server/gateway gửi lặp lại.
 * - Sắp xếp tăng dần theo `seq` kể cả khi các frame đến lệch thứ tự.
 * - Phát hiện lỗ hổng `seq` (từ frame đến sớm hoặc từ `ws.heartbeat` `last_seq`) để kích hoạt gọi bù `afterSeq`.
 * - Đệm các cập nhật đến trước tin gốc theo `seq` (edit/delete/reaction out-of-order) và áp dụng ngay khi tin gốc tới.
 */
export class ChannelReorderBuffer {
  private readonly bySeq = new Map<number, ChatMessageItem>();
  private readonly pendingMutations = new Map<
    number,
    Array<(msg: ChatMessageItem) => ChatMessageItem>
  >();
  private ordered: ChatMessageItem[] = [];
  private maxObservedSeq = 0;

  private applyWithPending(msg: ChatMessageItem): ChatMessageItem {
    let updated = msg;
    const queued = this.pendingMutations.get(msg.seq);
    if (queued && queued.length > 0) {
      for (const fn of queued) {
        updated = fn(updated);
      }
      this.pendingMutations.delete(msg.seq);
    }
    return updated;
  }

  seed(messages: ChatMessageItem[]): void {
    for (const raw of messages) {
      const msg = this.applyWithPending(raw);
      const existing = this.bySeq.get(msg.seq);
      if (!existing) {
        this.bySeq.set(msg.seq, msg);
      } else {
        this.bySeq.set(msg.seq, msg);
      }
      if (msg.seq > this.maxObservedSeq) {
        this.maxObservedSeq = msg.seq;
      }
    }
    this.rebuildOrdered();
  }

  push(raw: ChatMessageItem): ReorderPushResult {
    if (this.bySeq.has(raw.seq)) {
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

  applyEdit(seq: number, content: string, editedAt: string): void {
    const existing = this.bySeq.get(seq);
    if (existing) {
      this.bySeq.set(seq, applyEditToItem(existing, content, editedAt));
      this.rebuildOrdered();
      return;
    }
    const list = this.pendingMutations.get(seq) ?? [];
    list.push((msg) => applyEditToItem(msg, content, editedAt));
    this.pendingMutations.set(seq, list);
  }

  applyDelete(seq: number, deletedAt: string): void {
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

  applyReaction(seq: number, emoji: string, userId: string, added: boolean): void {
    const existing = this.bySeq.get(seq);
    if (existing) {
      this.bySeq.set(seq, applyReactionToItem(existing, emoji, userId, added));
      this.rebuildOrdered();
      return;
    }
    const list = this.pendingMutations.get(seq) ?? [];
    list.push((msg) => applyReactionToItem(msg, emoji, userId, added));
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
  }
}
