export interface ChatMessageItem {
  id: string;
  workspaceId: string;
  channelId: string;
  seq: number;
  clientMessageId: string;
  senderId: string;
  senderDisplayName: string;
  content: string;
  createdAt: string;
}

export interface ReorderPushResult {
  inserted: boolean;
  /** Nếu phát hiện lỗ hổng seq (hoặc heartbeat cao hơn), cần gọi API bù tin `afterSeq` */
  gapAfterSeq: number | null;
}

/**
 * Bộ đệm sắp xếp & khử trùng tin nhắn phía client theo `seq` (ADR-0006 §3.2):
 * - Khử trùng theo `seq` dù server/gateway gửi lặp lại.
 * - Sắp xếp tăng dần theo `seq` kể cả khi các frame đến lệch thứ tự.
 * - Phát hiện lỗ hổng `seq` (từ frame đến sớm hoặc từ `ws.heartbeat` `last_seq`) để kích hoạt gọi bù `afterSeq`.
 */
export class ChannelReorderBuffer {
  private readonly bySeq = new Map<number, ChatMessageItem>();
  private ordered: ChatMessageItem[] = [];
  private maxObservedSeq = 0;

  seed(messages: ChatMessageItem[]): void {
    for (const msg of messages) {
      if (!this.bySeq.has(msg.seq)) {
        this.bySeq.set(msg.seq, msg);
      }
      if (msg.seq > this.maxObservedSeq) {
        this.maxObservedSeq = msg.seq;
      }
    }
    this.rebuildOrdered();
  }

  push(msg: ChatMessageItem): ReorderPushResult {
    if (this.bySeq.has(msg.seq)) {
      return { inserted: false, gapAfterSeq: this.detectGap() };
    }
    this.bySeq.set(msg.seq, msg);
    if (msg.seq > this.maxObservedSeq) {
      this.maxObservedSeq = msg.seq;
    }
    this.rebuildOrdered();
    return { inserted: true, gapAfterSeq: this.detectGap() };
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
