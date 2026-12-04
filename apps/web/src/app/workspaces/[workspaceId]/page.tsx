"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  ChannelReorderBuffer,
  createWsHeartbeatWatchdog,
  MAX_EXPANDED_BUFFER_MESSAGES,
  WS_HEARTBEAT_INTERVAL_MS,
  type ChatMessageItem,
  type UnreadChannelSummaryItem,
  type WorkspaceRole,
} from "@nexushub/shared";
import { GlobalSearchModal } from "../../../components/global-search-modal";
import { apiRequest, clearAccessToken, ensureAccessToken } from "../../../lib/api-client";

interface WorkspaceDetail {
  id: string;
  slug: string;
  name: string;
  maxMembers: number;
  myRole: WorkspaceRole;
}

interface ChannelItem {
  id: string;
  name: string;
  type: "PUBLIC" | "PRIVATE" | "DM";
  isMember: boolean;
  lastSeq: number;
}

interface MemberItem {
  id: string;
  email: string;
  displayName: string;
  role: WorkspaceRole;
  status: string;
}

interface ChannelMemberItem {
  id: string;
  displayName: string;
  role: string;
}

interface PendingOutgoing {
  clientMessageId: string;
  channelId: string;
  content: string;
  status: "sending" | "sent" | "failed";
  seq?: number;
}

const QUICK_EMOJIS = ["👍", "❤️", "🎉"];

export default function WorkspaceDetailPage() {
  const params = useParams<{ workspaceId: string }>();
  const router = useRouter();
  const workspaceId = params.workspaceId;

  const [workspace, setWorkspace] = useState<WorkspaceDetail | null>(null);
  const [myUserId, setMyUserId] = useState<string | null>(null);
  const [joinedChannels, setJoinedChannels] = useState<ChannelItem[]>([]);
  const [browseChannels, setBrowseChannels] = useState<ChannelItem[]>([]);
  const [unreadMap, setUnreadMap] = useState<Record<string, UnreadChannelSummaryItem>>({});
  const [members, setMembers] = useState<MemberItem[]>([]);
  const [channelMembers, setChannelMembers] = useState<ChannelMemberItem[]>([]);
  const [activeChannelId, setActiveChannelId] = useState<string | null>(null);

  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [pendingOutgoing, setPendingOutgoing] = useState<PendingOutgoing[]>([]);

  const [messageInput, setMessageInput] = useState("");
  const [selectedMentionIds, setSelectedMentionIds] = useState<string[]>([]);
  const [mentionChannelFlag, setMentionChannelFlag] = useState(false);

  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingContent, setEditingContent] = useState("");

  const [threadParent, setThreadParent] = useState<ChatMessageItem | null>(null);
  const [threadReplies, setThreadReplies] = useState<ChatMessageItem[]>([]);
  const [threadInput, setThreadInput] = useState("");
  const [threadAlsoChannel, setThreadAlsoChannel] = useState(false);

  const [newChannelName, setNewChannelName] = useState("");
  const [newChannelType, setNewChannelType] = useState<"PUBLIC" | "PRIVATE">("PUBLIC");
  const [docs, setDocs] = useState<Array<{ id: string; title: string; myRole: string }>>([]);
  const [newDocTitle, setNewDocTitle] = useState("");
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [inviteRole, setInviteRole] = useState<"MEMBER" | "ADMIN" | "GUEST">("MEMBER");
  const [wsStatus, setWsStatus] = useState<"connecting" | "connected" | "disconnected">(
    "disconnected",
  );
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const bufferRef = useRef<ChannelReorderBuffer>(new ChannelReorderBuffer());
  const activeChannelRef = useRef<string | null>(null);
  const threadParentIdRef = useRef<string | null>(null);
  const ackTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const syncMessagesFromBuffer = useCallback(() => {
    const ordered = [...bufferRef.current.getMessages()];
    setMessages(ordered);
    const oldestSeq = bufferRef.current.getOldestSeq();
    if (
      bufferRef.current.getEvictedFloorSeq() > 0 &&
      oldestSeq > 1 &&
      ordered.length < MAX_EXPANDED_BUFFER_MESSAGES
    ) {
      setHasMoreHistory(true);
      setNextBeforeSeq((prev) => (prev === null || prev < oldestSeq ? oldestSeq : prev));
    } else if (ordered.length >= MAX_EXPANDED_BUFFER_MESSAGES) {
      setHasMoreHistory(false);
    }
    const confirmedClientIds = new Set(ordered.map((m) => m.clientMessageId));
    setPendingOutgoing((prev) => prev.filter((p) => !confirmedClientIds.has(p.clientMessageId)));
    const pId = threadParentIdRef.current;
    if (pId) {
      const updatedParent = ordered.find((m) => m.id === pId);
      if (updatedParent) setThreadParent(updatedParent);
    }
  }, []);

  const loadUnreadSummary = useCallback(async () => {
    try {
      const res = await apiRequest<{ items: UnreadChannelSummaryItem[] }>(
        `/api/v1/workspaces/${workspaceId}/unread-summary`,
      );
      const next: Record<string, UnreadChannelSummaryItem> = {};
      for (const item of res.items) {
        next[item.channelId] = item;
      }
      setUnreadMap(next);
    } catch {
      // Bỏ qua lỗi mạng tạm thời khi polling unread
    }
  }, [workspaceId]);

  const markChannelAsRead = useCallback(
    async (channelId: string, lastReadSeq: number) => {
      if (lastReadSeq <= 0) return;
      try {
        await apiRequest(`/api/v1/workspaces/${workspaceId}/channels/${channelId}/read`, {
          method: "POST",
          body: { lastReadSeq },
        });
        setUnreadMap((prev) => {
          const cur = prev[channelId];
          if (!cur) return prev;
          return {
            ...prev,
            [channelId]: {
              ...cur,
              lastReadSeq: Math.max(cur.lastReadSeq, lastReadSeq),
              unreadCount: 0,
              mentionCount: 0,
            },
          };
        });
      } catch {
        // Thử lại ở lần kế
      }
    },
    [workspaceId],
  );

  const catchUpAfterSeq = useCallback(
    async (channelId: string, afterSeq: number) => {
      try {
        const res = await apiRequest<{ items: ChatMessageItem[] }>(
          `/api/v1/workspaces/${workspaceId}/channels/${channelId}/messages?afterSeq=${afterSeq}&limit=100`,
        );
        if (activeChannelRef.current !== channelId) return;
        bufferRef.current.seed(res.items);
        syncMessagesFromBuffer();
        const latest = bufferRef.current.getLatestSeq();
        if (latest > 0) void markChannelAsRead(channelId, latest);
      } catch {
        // Sẽ bù lại ở chu kỳ kế tiếp nếu đang offline
      }
    },
    [markChannelAsRead, syncMessagesFromBuffer, workspaceId],
  );

  const loadChannels = useCallback(async () => {
    const chRes = await apiRequest<{
      channels: ChannelItem[];
      joined: ChannelItem[];
      browsePublic: ChannelItem[];
    }>(`/api/v1/workspaces/${workspaceId}/channels`);
    setJoinedChannels(chRes.joined);
    setBrowseChannels(chRes.browsePublic);
    if (!activeChannelRef.current) {
      const requestedChannelId =
        typeof window !== "undefined"
          ? new globalThis.URLSearchParams(window.location.search).get("channelId")
          : null;
      const matched = requestedChannelId
        ? (chRes.joined.find((c) => c.id === requestedChannelId) ??
          chRes.browsePublic.find((c) => c.id === requestedChannelId))
        : undefined;
      const initialId = matched?.id ?? chRes.joined[0]?.id ?? null;
      if (initialId) {
        activeChannelRef.current = initialId;
        setActiveChannelId(initialId);
      }
    }
    await loadUnreadSummary();
  }, [loadUnreadSummary, workspaceId]);

  const loadDocs = useCallback(async () => {
    try {
      const docRes = await apiRequest<{
        items: Array<{ id: string; title: string; myRole: string }>;
      }>(`/api/v1/workspaces/${workspaceId}/docs`);
      setDocs(docRes.items);
    } catch {
      // Guest không có docs grant vẫn tải Workspace bình thường
    }
  }, [workspaceId]);

  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const token = await ensureAccessToken();
        if (!token) {
          if (active) router.replace("/login");
          return;
        }
        const wsRes = await apiRequest<WorkspaceDetail>(`/api/v1/workspaces/${workspaceId}`, {
          token,
        });
        if (!active) return;
        setWorkspace(wsRes);
        await Promise.all([loadChannels(), loadDocs()]);
        if (wsRes.myRole !== "GUEST") {
          const memRes = await apiRequest<{ members: MemberItem[] }>(
            `/api/v1/workspaces/${workspaceId}/members`,
          );
          if (active) setMembers(memRes.members);
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Không thể tải Workspace");
      }
    }
    void init();
    return () => {
      active = false;
    };
  }, [loadChannels, loadDocs, router, workspaceId]);

  // Polling unread summary (kênh chưa mở trên màn hình vẫn hiện badge đúng ADR-0011)
  useEffect(() => {
    if (!workspace) return;
    const timer = setInterval(() => {
      void loadChannels();
    }, 5_000);
    return () => clearInterval(timer);
  }, [loadChannels, workspace]);

  // Nạp lịch sử ban đầu & thành viên kênh khi chọn kênh
  useEffect(() => {
    if (!activeChannelId) return;
    activeChannelRef.current = activeChannelId;
    threadParentIdRef.current = null;
    bufferRef.current = new ChannelReorderBuffer();
    setMessages([]);
    setPendingOutgoing([]);
    setThreadParent(null);
    setThreadReplies([]);
    setEditingMessageId(null);
    setSelectedMentionIds([]);
    setMentionChannelFlag(false);

    let active = true;
    async function loadHistory() {
      try {
        const hist = await apiRequest<{
          items: ChatMessageItem[];
          hasMore: boolean;
          nextBeforeSeq: number | null;
          channelLastSeq: number;
        }>(`/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages?limit=30`);
        if (!active || activeChannelRef.current !== activeChannelId) return;
        bufferRef.current.seed(hist.items);
        syncMessagesFromBuffer();
        setHasMoreHistory(hist.hasMore);
        setNextBeforeSeq(hist.nextBeforeSeq);
        if (hist.channelLastSeq > 0) {
          void markChannelAsRead(activeChannelId!, hist.channelLastSeq);
        }

        if (workspace && workspace.myRole !== "GUEST") {
          const chMem = await apiRequest<{ items: ChannelMemberItem[] }>(
            `/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/members`,
          ).catch(() => ({ items: [] }));
          if (active) setChannelMembers(chMem.items);
        }

        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              v: 1,
              type: "channel.subscribe",
              id: crypto.randomUUID(),
              ts: new Date().toISOString(),
              payload: {
                channelId: activeChannelId,
                lastSeq: bufferRef.current.getHighestContiguousSeq(),
              },
            }),
          );
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : "Không thể tải lịch sử chat");
      }
    }
    void loadHistory();
    return () => {
      active = false;
    };
  }, [activeChannelId, markChannelAsRead, syncMessagesFromBuffer, workspace, workspaceId]);

  // Kết nối WebSocket qua One-time WS Ticket & tự nối lại kèm watchdog 2 chu kỳ heartbeat
  useEffect(() => {
    if (!workspace) return;
    let cancelled = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let currentWs: WebSocket | null = null;
    let currentWatchdog: ReturnType<typeof createWsHeartbeatWatchdog> | null = null;
    const timersMap = ackTimersRef.current;

    async function connect() {
      if (cancelled || !navigator.onLine) {
        setWsStatus("disconnected");
        return;
      }
      setWsStatus("connecting");
      try {
        const token = await ensureAccessToken();
        if (!token || cancelled) return;
        const [cfgRes, ticketRes] = await Promise.all([
          fetch("/api/runtime-config").then((r) => r.json() as Promise<{ wsUrl: string }>),
          apiRequest<{ ticket: string }>("/api/v1/ws-ticket", { method: "POST", token }),
        ]);
        if (cancelled) return;

        const ws = new WebSocket(
          `${cfgRes.wsUrl}/ws/chat?ticket=${encodeURIComponent(ticketRes.ticket)}`,
        );
        currentWs = ws;
        wsRef.current = ws;

        const watchdog = createWsHeartbeatWatchdog({
          heartbeatIntervalMs: WS_HEARTBEAT_INTERVAL_MS,
          maxMissedCycles: 2,
          sendPing: () => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  v: 1,
                  type: "ws.ping",
                  id: crypto.randomUUID(),
                  ts: new Date().toISOString(),
                  payload: {},
                }),
              );
            }
          },
          onTimeout: () => {
            if (wsRef.current === ws) wsRef.current = null;
            ws.onclose = null;
            try {
              ws.close(4000, "HEARTBEAT_TIMEOUT");
            } catch {
              // ignore
            }
            setWsStatus("disconnected");
            if (!cancelled && navigator.onLine) {
              reconnectTimer = setTimeout(() => void connect(), 400);
            }
          },
        });
        currentWatchdog?.stop();
        currentWatchdog = watchdog;
        watchdog.start();

        ws.onmessage = (event) => {
          watchdog.recordActivity();
          try {
            const env = JSON.parse(String(event.data)) as {
              type: string;
              payload: Record<string, unknown>;
            };
            if (env.type === "ws.ready") {
              if (typeof env.payload.userId === "string") {
                setMyUserId(env.payload.userId);
              }
              setWsStatus("connected");
              if (activeChannelRef.current) {
                ws.send(
                  JSON.stringify({
                    v: 1,
                    type: "channel.subscribe",
                    id: crypto.randomUUID(),
                    ts: new Date().toISOString(),
                    payload: {
                      channelId: activeChannelRef.current,
                      lastSeq: bufferRef.current.getHighestContiguousSeq(),
                    },
                  }),
                );
              }
              return;
            }
            if (env.type === "channel.subscribed") {
              const chId = String(env.payload.channelId ?? "");
              const serverSeq = Number(env.payload.currentLastSeq ?? 0);
              if (chId === activeChannelRef.current) {
                const gapAfter = bufferRef.current.observeServerLastSeq(serverSeq);
                if (gapAfter !== null) {
                  void catchUpAfterSeq(chId, gapAfter);
                }
              }
              return;
            }
            if (env.type === "chat.ack") {
              const cmid = String(env.payload.clientMessageId ?? "");
              const seq = Number(env.payload.seq ?? 0);
              const timer = timersMap.get(cmid);
              if (timer) {
                clearTimeout(timer);
                timersMap.delete(cmid);
              }
              setPendingOutgoing((prev) =>
                prev.map((item) =>
                  item.clientMessageId === cmid ? { ...item, status: "sent", seq } : item,
                ),
              );
              return;
            }
            if (env.type === "chat.message") {
              const msg = env.payload as unknown as ChatMessageItem;
              if (msg.channelId === activeChannelRef.current) {
                const { gapAfterSeq } = bufferRef.current.push(msg);
                if (msg.parentMessageId) {
                  bufferRef.current.incrementReplyCount(msg.parentMessageId);
                  if (threadParentIdRef.current === msg.parentMessageId) {
                    setThreadReplies((prev) =>
                      prev.some((r) => r.id === msg.id) ? prev : [...prev, msg],
                    );
                  }
                }
                syncMessagesFromBuffer();
                void markChannelAsRead(msg.channelId, msg.seq);
                if (gapAfterSeq !== null) {
                  void catchUpAfterSeq(msg.channelId, gapAfterSeq);
                }
              } else {
                void loadUnreadSummary();
              }
              return;
            }
            if (env.type === "chat.message_updated") {
              const msg = env.payload as unknown as ChatMessageItem;
              if (msg.channelId === activeChannelRef.current) {
                bufferRef.current.applyEdit(
                  msg.seq,
                  msg.content,
                  msg.editedAt ?? "",
                  msg.editVersion,
                );
                syncMessagesFromBuffer();
                const merged = bufferRef.current.getMessages().find((m) => m.id === msg.id);
                if (merged) {
                  setThreadReplies((prev) => prev.map((r) => (r.id === msg.id ? merged : r)));
                }
              }
              return;
            }
            if (env.type === "chat.message_deleted") {
              const chId = String(env.payload.channelId ?? "");
              const msgId = String(env.payload.messageId ?? "");
              const seq = Number(env.payload.seq ?? 0);
              const deletedAt = String(env.payload.deletedAt ?? new Date().toISOString());
              if (chId === activeChannelRef.current) {
                bufferRef.current.applyDelete(seq, deletedAt);
                syncMessagesFromBuffer();
                setThreadReplies((prev) =>
                  prev.map((r) => (r.id === msgId ? { ...r, content: "", deletedAt } : r)),
                );
              }
              void loadUnreadSummary();
              return;
            }
            if (env.type === "chat.reaction_added" || env.type === "chat.reaction_removed") {
              const chId = String(env.payload.channelId ?? "");
              const msgId = String(env.payload.messageId ?? "");
              const seq = Number(env.payload.seq ?? 0);
              const emoji = String(env.payload.emoji ?? "");
              const userId = String(env.payload.userId ?? "");
              const reactionVersion =
                typeof env.payload.reactionVersion === "number"
                  ? env.payload.reactionVersion
                  : undefined;
              const added = env.type === "chat.reaction_added";
              if (chId === activeChannelRef.current) {
                bufferRef.current.applyReaction(seq, emoji, userId, added, reactionVersion);
                syncMessagesFromBuffer();
                setThreadReplies((prev) =>
                  prev.map((r) => {
                    if (r.id !== msgId) return r;
                    if (
                      typeof reactionVersion === "number" &&
                      typeof r.reactionVersion === "number" &&
                      reactionVersion <= r.reactionVersion
                    ) {
                      return r;
                    }
                    const tempBuf = new ChannelReorderBuffer();
                    tempBuf.seed([r]);
                    tempBuf.applyReaction(r.seq, emoji, userId, added, reactionVersion);
                    return tempBuf.getMessages()[0]!;
                  }),
                );
              }
              return;
            }
            if (env.type === "ws.heartbeat") {
              const seqs = env.payload.channelSeqs as Record<string, number> | undefined;
              const chId = activeChannelRef.current;
              if (seqs && chId && typeof seqs[chId] === "number") {
                const gapAfter = bufferRef.current.observeServerLastSeq(seqs[chId]!);
                if (gapAfter !== null) {
                  void catchUpAfterSeq(chId, gapAfter);
                }
              }
            }
          } catch {
            // Bỏ qua frame lỗi cú pháp
          }
        };

        ws.onclose = () => {
          watchdog.stop();
          if (wsRef.current === ws) wsRef.current = null;
          setWsStatus("disconnected");
          if (!cancelled && navigator.onLine) {
            reconnectTimer = setTimeout(() => void connect(), 600);
          }
        };
      } catch {
        setWsStatus("disconnected");
        if (!cancelled && navigator.onLine) {
          reconnectTimer = setTimeout(() => void connect(), 1000);
        }
      }
    }

    void connect();

    const onOffline = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsStatus("disconnected");
    };

    const onOnline = () => {
      if (!wsRef.current && !cancelled) {
        if (reconnectTimer) clearTimeout(reconnectTimer);
        void connect();
      }
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);

    return () => {
      cancelled = true;
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      for (const timer of timersMap.values()) clearTimeout(timer);
      timersMap.clear();
      currentWatchdog?.stop();
      currentWs?.close();
    };
  }, [catchUpAfterSeq, loadUnreadSummary, markChannelAsRead, syncMessagesFromBuffer, workspace]);

  function dispatchChatMessage(
    channelId: string,
    content: string,
    clientMessageId: string,
    extra?: {
      mentionedUserIds?: string[];
      mentionChannel?: boolean;
    },
  ) {
    setPendingOutgoing((prev) => {
      const exists = prev.some((p) => p.clientMessageId === clientMessageId);
      if (exists) {
        return prev.map((p) =>
          p.clientMessageId === clientMessageId ? { ...p, status: "sending" } : p,
        );
      }
      return [...prev, { clientMessageId, channelId, content, status: "sending" }];
    });

    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setPendingOutgoing((prev) =>
        prev.map((p) => (p.clientMessageId === clientMessageId ? { ...p, status: "failed" } : p)),
      );
      return;
    }

    const timer = setTimeout(() => {
      setPendingOutgoing((prev) =>
        prev.map((p) =>
          p.clientMessageId === clientMessageId && p.status === "sending"
            ? { ...p, status: "failed" }
            : p,
        ),
      );
    }, 3000);
    ackTimersRef.current.set(clientMessageId, timer);

    ws.send(
      JSON.stringify({
        v: 1,
        type: "chat.send",
        id: crypto.randomUUID(),
        ts: new Date().toISOString(),
        payload: {
          channelId,
          clientMessageId,
          content,
          ...(extra?.mentionedUserIds && extra.mentionedUserIds.length > 0
            ? { mentionedUserIds: extra.mentionedUserIds }
            : {}),
          ...(extra?.mentionChannel ? { mentionChannel: true } : {}),
        },
      }),
    );
  }

  function handleSendMessage(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const content = messageInput.trim();
    if (!content || !activeChannelId) return;
    const mentionIds = [...selectedMentionIds];
    const mChannel = mentionChannelFlag;
    setMessageInput("");
    setSelectedMentionIds([]);
    setMentionChannelFlag(false);
    dispatchChatMessage(activeChannelId, content, crypto.randomUUID(), {
      mentionedUserIds: mentionIds,
      mentionChannel: mChannel,
    });
  }

  async function handleSaveEdit(messageId: string) {
    if (!activeChannelId || !editingContent.trim()) return;
    try {
      await apiRequest(
        `/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages/${messageId}`,
        { method: "PATCH", body: { content: editingContent.trim() } },
      );
      setEditingMessageId(null);
      setEditingContent("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể sửa tin nhắn");
    }
  }

  async function handleDeleteMessage(messageId: string) {
    if (!activeChannelId) return;
    try {
      await apiRequest(
        `/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages/${messageId}`,
        { method: "DELETE" },
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể xoá tin nhắn");
    }
  }

  async function handleToggleReaction(msg: ChatMessageItem, emoji: string) {
    if (!activeChannelId) return;
    const existing = msg.reactions?.find((r) => r.emoji === emoji);
    const alreadyReacted = Boolean(myUserId && existing?.userIds.includes(myUserId));
    if (alreadyReacted) {
      await apiRequest(
        `/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages/${msg.id}/reactions/${encodeURIComponent(emoji)}`,
        { method: "DELETE" },
      );
    } else {
      await apiRequest(
        `/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages/${msg.id}/reactions`,
        { method: "POST", body: { emoji } },
      );
    }
  }

  async function handleOpenThread(msg: ChatMessageItem) {
    if (!activeChannelId) return;
    threadParentIdRef.current = msg.id;
    setThreadParent(msg);
    const data = await apiRequest<{ parent: ChatMessageItem; items: ChatMessageItem[] }>(
      `/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages/${msg.id}/replies`,
    );
    setThreadParent(data.parent);
    setThreadReplies(data.items);
  }

  async function handleSendThreadReply(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!activeChannelId || !threadParent || !threadInput.trim()) return;
    const text = threadInput.trim();
    const alsoChannel = threadAlsoChannel;
    setThreadInput("");
    setThreadAlsoChannel(false);
    await apiRequest(`/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages`, {
      method: "POST",
      body: {
        content: text,
        clientMessageId: crypto.randomUUID(),
        parentMessageId: threadParent.id,
        alsoSendToChannel: alsoChannel,
      },
    });
  }

  async function handleToggleMute(channelId: string) {
    const currentlyMuted = Boolean(unreadMap[channelId]?.isMuted);
    const res = await apiRequest<{ isMuted: boolean }>(
      `/api/v1/workspaces/${workspaceId}/channels/${channelId}/mute`,
      { method: "PATCH", body: { isMuted: !currentlyMuted } },
    );
    setUnreadMap((prev) => {
      const cur = prev[channelId];
      if (!cur) return prev;
      return { ...prev, [channelId]: { ...cur, isMuted: res.isMuted } };
    });
  }

  async function handleLoadOlder() {
    if (!activeChannelId || nextBeforeSeq === null) return;
    const hist = await apiRequest<{
      items: ChatMessageItem[];
      hasMore: boolean;
      nextBeforeSeq: number | null;
    }>(
      `/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages?beforeSeq=${nextBeforeSeq}&limit=30`,
    );
    const prepended = bufferRef.current.prependHistory(hist.items);
    syncMessagesFromBuffer();
    if (prepended.cappedAtMax) {
      setHasMoreHistory(false);
    } else {
      setHasMoreHistory(hist.hasMore);
      setNextBeforeSeq(hist.nextBeforeSeq);
    }
  }

  async function handleCreateChannel(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!newChannelName.trim()) return;
    const created = await apiRequest<{ id: string }>(`/api/v1/workspaces/${workspaceId}/channels`, {
      method: "POST",
      body: { name: newChannelName.trim(), type: newChannelType },
    });
    setNewChannelName("");
    await loadChannels();
    setActiveChannelId(created.id);
  }

  async function handleJoinPublic(channelId: string) {
    await apiRequest(`/api/v1/workspaces/${workspaceId}/channels/${channelId}/join`, {
      method: "POST",
    });
    await loadChannels();
    setActiveChannelId(channelId);
  }

  async function handleCreateDoc(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!newDocTitle.trim()) return;
    const created = await apiRequest<{ id: string }>(`/api/v1/workspaces/${workspaceId}/docs`, {
      method: "POST",
      body: { title: newDocTitle.trim(), aclMode: "WORKSPACE", defaultRole: "EDITOR" },
    });
    setNewDocTitle("");
    await loadDocs();
    router.push(`/workspaces/${workspaceId}/docs/${created.id}`);
  }

  async function handleStartDm(targetUserId: string) {
    const dm = await apiRequest<{ id: string }>(`/api/v1/workspaces/${workspaceId}/dms`, {
      method: "POST",
      body: { targetUserId },
    });
    await loadChannels();
    setActiveChannelId(dm.id);
  }

  async function handleCreateInvite() {
    setError(null);
    try {
      const payload =
        inviteRole === "GUEST"
          ? {
              role: "GUEST",
              expiresInHours: 48,
              scopedResourceGrants: {
                channelIds: activeChannelId ? [activeChannelId] : [],
              },
            }
          : { role: inviteRole, expiresInHours: 48 };
      const res = await apiRequest<{ token: string }>(`/api/v1/workspaces/${workspaceId}/invites`, {
        method: "POST",
        body: payload,
      });
      setInviteToken(res.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không thể tạo link mời");
    }
  }

  async function handleLogout() {
    try {
      await apiRequest("/api/v1/auth/logout", {
        method: "POST",
        includeCsrf: true,
      });
    } finally {
      clearAccessToken();
      router.push("/login");
    }
  }

  if (error) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center gap-4 px-6">
        <p role="alert" className="rounded-md bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
        <Link href="/workspaces" className="text-sm font-medium text-blue-600 hover:underline">
          Quay lại danh sách Workspace
        </Link>
      </main>
    );
  }

  if (!workspace) {
    return (
      <main className="mx-auto flex min-h-screen max-w-2xl items-center justify-center px-6">
        <p className="text-sm text-slate-600">Đang tải thông tin Workspace...</p>
      </main>
    );
  }

  const activeChannel =
    joinedChannels.find((c) => c.id === activeChannelId) ??
    browseChannels.find((c) => c.id === activeChannelId);
  const activeUnread = activeChannelId ? unreadMap[activeChannelId] : undefined;
  const visibleMessages = messages.filter((m) => !m.parentMessageId || m.alsoSendToChannel);
  const canDeleteAny = workspace.myRole === "OWNER" || workspace.myRole === "ADMIN";

  return (
    <main className="mx-auto flex min-h-screen max-w-6xl flex-col gap-4 px-6 py-6">
      <header className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-blue-600">
            Workspace · {workspace.myRole} · WS: {wsStatus}
          </p>
          <h1 className="text-2xl font-bold text-slate-900">{workspace.name}</h1>
        </div>
        <div className="flex items-center gap-3">
          <GlobalSearchModal
            workspaceId={workspaceId}
            onSelectChannel={(chId) => {
              activeChannelRef.current = chId;
              setActiveChannelId(chId);
            }}
          />
          <Link
            href="/workspaces"
            className="rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100"
          >
            Đổi Workspace
          </Link>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-100"
          >
            Đăng xuất
          </button>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
        <aside className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <section>
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Kênh đã tham gia ({joinedChannels.length})
            </h2>
            <ul className="mt-2 space-y-1">
              {joinedChannels.map((ch) => {
                const summary = unreadMap[ch.id];
                const unread = summary?.unreadCount ?? 0;
                const mentions = summary?.mentionCount ?? 0;
                const isMuted = Boolean(summary?.isMuted);
                return (
                  <li key={ch.id}>
                    <button
                      type="button"
                      onClick={() => setActiveChannelId(ch.id)}
                      className={`flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-sm ${
                        activeChannelId === ch.id
                          ? "bg-blue-600 font-medium text-white"
                          : "text-slate-800 hover:bg-slate-200"
                      }`}
                    >
                      <span className="truncate">#{ch.name}</span>
                      <span className="flex items-center gap-1">
                        {mentions > 0 ? (
                          <span
                            data-testid={`mention-badge-${ch.name}`}
                            className="rounded-full bg-red-600 px-1.5 py-0.5 text-[10px] font-bold text-white"
                          >
                            @{mentions}
                          </span>
                        ) : null}
                        {unread > 0 && !isMuted ? (
                          <span
                            data-testid={`unread-badge-${ch.name}`}
                            className="rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-white"
                          >
                            {unread}
                          </span>
                        ) : null}
                        {unread > 0 && isMuted ? (
                          <span
                            data-testid={`muted-dot-${ch.name}`}
                            title="Kênh đã tắt thông báo có tin mới"
                            className="inline-block h-2.5 w-2.5 rounded-full bg-slate-400"
                          />
                        ) : null}
                        <span className="text-[11px] opacity-80">{ch.type}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {workspace.myRole !== "GUEST" ? (
            <>
              <section>
                <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Duyệt kênh công khai ({browseChannels.length})
                </h2>
                <ul className="mt-2 space-y-1">
                  {browseChannels.map((ch) => (
                    <li
                      key={ch.id}
                      className="flex items-center justify-between rounded bg-white px-2.5 py-1.5 text-sm"
                    >
                      <span>#{ch.name}</span>
                      <button
                        type="button"
                        onClick={() => void handleJoinPublic(ch.id)}
                        className="rounded bg-slate-900 px-2 py-0.5 text-xs text-white"
                      >
                        Tham gia
                      </button>
                    </li>
                  ))}
                </ul>
              </section>

              <section>
                <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Tạo kênh
                </h2>
                <form onSubmit={(e) => void handleCreateChannel(e)} className="mt-2 space-y-2">
                  <input
                    name="channelName"
                    type="text"
                    value={newChannelName}
                    onChange={(e) => setNewChannelName(e.target.value)}
                    placeholder="Tên kênh mới"
                    className="w-full rounded border border-slate-300 bg-white px-2.5 py-1 text-sm"
                  />
                  <div className="flex gap-2">
                    <select
                      aria-label="Loại kênh"
                      value={newChannelType}
                      onChange={(e) => setNewChannelType(e.target.value as "PUBLIC" | "PRIVATE")}
                      className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                    >
                      <option value="PUBLIC">PUBLIC</option>
                      <option value="PRIVATE">PRIVATE</option>
                    </select>
                    <button
                      type="submit"
                      className="flex-1 rounded bg-slate-900 px-2.5 py-1 text-xs font-medium text-white"
                    >
                      Tạo kênh
                    </button>
                  </div>
                </form>
              </section>

              <section>
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                    Tài liệu cộng tác ({docs.length})
                  </h2>
                  <Link
                    data-testid="nav-wiki-link"
                    href={`/workspaces/${workspaceId}/wiki`}
                    className="rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100"
                  >
                    Wiki Workspace →
                  </Link>
                </div>
                <ul className="mt-2 space-y-1">
                  {docs.map((d) => (
                    <li key={d.id}>
                      <Link
                        href={`/workspaces/${workspaceId}/docs/${d.id}`}
                        className="flex items-center justify-between rounded bg-white px-2.5 py-1.5 text-sm text-slate-800 hover:bg-slate-200"
                      >
                        <span className="truncate">{d.title}</span>
                        <span className="text-[10px] text-slate-500">{d.myRole}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
                <form onSubmit={(e) => void handleCreateDoc(e)} className="mt-2 flex gap-1.5">
                  <input
                    data-testid="new-doc-title-input"
                    type="text"
                    value={newDocTitle}
                    onChange={(e) => setNewDocTitle(e.target.value)}
                    placeholder="Tên tài liệu mới"
                    className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                  />
                  <button
                    data-testid="create-doc-btn"
                    type="submit"
                    className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700"
                  >
                    Tạo Doc
                  </button>
                </form>
              </section>

              <section>
                <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Nhắn tin DM ({members.length})
                </h2>
                <ul className="mt-2 space-y-1">
                  {members.map((m) => (
                    <li
                      key={m.id}
                      className="flex items-center justify-between rounded bg-white px-2.5 py-1 text-xs"
                    >
                      <span>{m.displayName}</span>
                      <button
                        type="button"
                        onClick={() => void handleStartDm(m.id)}
                        className="rounded border border-slate-300 px-2 py-0.5 hover:bg-slate-100"
                      >
                        DM
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          ) : null}

          {workspace.myRole === "OWNER" || workspace.myRole === "ADMIN" ? (
            <section className="border-t border-slate-200 pt-3">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Mời thành viên
              </h2>
              <div className="mt-2 flex gap-2">
                <select
                  aria-label="Vai trò mời"
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as "MEMBER" | "ADMIN" | "GUEST")}
                  className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                >
                  <option value="MEMBER">MEMBER</option>
                  <option value="ADMIN">ADMIN</option>
                  <option value="GUEST">GUEST</option>
                </select>
                <button
                  type="button"
                  onClick={() => void handleCreateInvite()}
                  className="flex-1 rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white"
                >
                  Tạo link mời
                </button>
              </div>
              {inviteToken ? (
                <p
                  data-testid="invite-link-output"
                  className="mt-2 break-all rounded bg-white p-2 font-mono text-[11px]"
                >
                  /invite/{inviteToken}
                </p>
              ) : null}
            </section>
          ) : null}
        </aside>

        <section
          className={`flex h-[580px] flex-col rounded-lg border border-slate-200 bg-white p-4 ${
            threadParent ? "md:col-span-2" : "md:col-span-3"
          }`}
        >
          <div className="flex items-center justify-between border-b border-slate-200 pb-2">
            <h2 className="text-base font-semibold text-slate-900">
              {activeChannel ? `#${activeChannel.name}` : "Chọn kênh để chat"}
            </h2>
            <div className="flex items-center gap-2">
              {activeChannelId ? (
                <button
                  type="button"
                  onClick={() => void handleToggleMute(activeChannelId)}
                  className="rounded border border-slate-300 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                >
                  {activeUnread?.isMuted ? "Bật thông báo" : "Tắt tiếng"}
                </button>
              ) : null}
              {hasMoreHistory ? (
                <button
                  type="button"
                  onClick={() => void handleLoadOlder()}
                  className="rounded border border-slate-300 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50"
                >
                  Tải thêm tin nhắn cũ
                </button>
              ) : null}
            </div>
          </div>

          <div data-testid="chat-message-list" className="my-3 flex-1 space-y-2 overflow-y-auto">
            {visibleMessages.map((msg) => {
              const isMine = myUserId !== null && msg.senderId === myUserId;
              const isDeleted = Boolean(msg.deletedAt);
              return (
                <div
                  key={msg.id}
                  data-seq={msg.seq}
                  data-testid={`message-item-${msg.seq}`}
                  className="rounded-md bg-slate-50 px-3 py-2 text-sm"
                >
                  <div className="flex items-center justify-between text-xs text-slate-500">
                    <span className="font-semibold text-slate-800">{msg.senderDisplayName}</span>
                    <span className="flex items-center gap-2">
                      {msg.editedAt && !isDeleted ? (
                        <span className="italic text-slate-400">(đã sửa)</span>
                      ) : null}
                      <span>#{msg.seq}</span>
                    </span>
                  </div>

                  {isDeleted ? (
                    <p className="mt-1 italic text-slate-400">Tin nhắn đã bị xoá</p>
                  ) : editingMessageId === msg.id ? (
                    <div className="mt-1 flex gap-2">
                      <input
                        aria-label="Sửa nội dung tin nhắn"
                        type="text"
                        value={editingContent}
                        onChange={(e) => setEditingContent(e.target.value)}
                        className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-sm"
                      />
                      <button
                        type="button"
                        onClick={() => void handleSaveEdit(msg.id)}
                        className="rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white"
                      >
                        Lưu
                      </button>
                      <button
                        type="button"
                        onClick={() => setEditingMessageId(null)}
                        className="rounded border border-slate-300 px-2 py-1 text-xs text-slate-700"
                      >
                        Huỷ
                      </button>
                    </div>
                  ) : (
                    <>
                      <p className="mt-1 text-slate-900">{msg.content}</p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                        {msg.reactions?.map((r) => {
                          const reacted = Boolean(myUserId && r.userIds.includes(myUserId));
                          return (
                            <button
                              key={r.emoji}
                              type="button"
                              onClick={() => void handleToggleReaction(msg, r.emoji)}
                              className={`rounded-full border px-2 py-0.5 ${
                                reacted
                                  ? "border-blue-400 bg-blue-50 text-blue-700"
                                  : "border-slate-300 bg-white text-slate-700"
                              }`}
                            >
                              {r.emoji} {r.count}
                            </button>
                          );
                        })}
                        {QUICK_EMOJIS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            aria-label={`React ${emoji} #${msg.seq}`}
                            onClick={() => void handleToggleReaction(msg, emoji)}
                            className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] hover:bg-slate-100"
                          >
                            {emoji}
                          </button>
                        ))}
                        {!msg.parentMessageId ? (
                          <button
                            type="button"
                            onClick={() => void handleOpenThread(msg)}
                            className="rounded border border-slate-200 bg-white px-2 py-0.5 text-slate-700 hover:bg-slate-100"
                          >
                            Trả lời ({msg.replyCount ?? 0})
                          </button>
                        ) : null}
                        {isMine ? (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMessageId(msg.id);
                              setEditingContent(msg.content);
                            }}
                            className="rounded border border-slate-200 bg-white px-2 py-0.5 text-slate-700 hover:bg-slate-100"
                          >
                            Sửa
                          </button>
                        ) : null}
                        {isMine || canDeleteAny ? (
                          <button
                            type="button"
                            onClick={() => void handleDeleteMessage(msg.id)}
                            className="rounded border border-red-200 bg-white px-2 py-0.5 text-red-700 hover:bg-red-50"
                          >
                            Xoá
                          </button>
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
              );
            })}

            {pendingOutgoing
              .filter((p) => p.channelId === activeChannelId)
              .map((p) => (
                <div
                  key={p.clientMessageId}
                  className="rounded-md border border-dashed border-slate-300 bg-slate-50 px-3 py-2 text-sm"
                >
                  <p className="text-slate-800">{p.content}</p>
                  <div className="mt-1 flex items-center gap-2 text-xs">
                    {p.status === "sending" ? (
                      <span className="text-slate-500">Đang gửi...</span>
                    ) : null}
                    {p.status === "sent" ? (
                      <span className="text-green-700">Đã gửi (#{p.seq})</span>
                    ) : null}
                    {p.status === "failed" ? (
                      <>
                        <span className="text-red-700">Lỗi gửi</span>
                        <button
                          type="button"
                          onClick={() =>
                            dispatchChatMessage(p.channelId, p.content, p.clientMessageId)
                          }
                          className="rounded bg-red-600 px-2 py-0.5 text-white"
                        >
                          Gửi lại
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              ))}
          </div>

          {channelMembers.length > 0 || canDeleteAny ? (
            <div className="mb-2 flex flex-wrap items-center gap-1.5 text-xs">
              {channelMembers
                .filter((m) => m.id !== myUserId)
                .map((m) => {
                  const selected = selectedMentionIds.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() =>
                        setSelectedMentionIds((prev) =>
                          selected ? prev.filter((x) => x !== m.id) : [...prev, m.id],
                        )
                      }
                      className={`rounded-full border px-2 py-0.5 ${
                        selected
                          ? "border-blue-500 bg-blue-50 text-blue-700"
                          : "border-slate-300 bg-white text-slate-600"
                      }`}
                    >
                      @{m.displayName}
                    </button>
                  );
                })}
              {canDeleteAny ? (
                <label className="ml-2 flex items-center gap-1 text-slate-600">
                  <input
                    type="checkbox"
                    checked={mentionChannelFlag}
                    onChange={(e) => setMentionChannelFlag(e.target.checked)}
                  />
                  @channel
                </label>
              ) : null}
            </div>
          ) : null}

          <form onSubmit={handleSendMessage} className="flex gap-2 border-t border-slate-200 pt-3">
            <input
              name="chatMessage"
              type="text"
              value={messageInput}
              onChange={(e) => setMessageInput(e.target.value)}
              placeholder="Nhập tin nhắn..."
              disabled={!activeChannelId}
              className="flex-1 rounded-md border border-slate-300 px-3 py-2 text-sm"
            />
            <button
              type="submit"
              disabled={!activeChannelId || messageInput.trim().length === 0}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              Gửi
            </button>
          </form>
        </section>

        {threadParent ? (
          <aside
            data-testid="thread-panel"
            className="flex h-[580px] flex-col rounded-lg border border-slate-200 bg-slate-50 p-4"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-2">
              <h3 className="text-sm font-semibold text-slate-900">Thread (#{threadParent.seq})</h3>
              <button
                type="button"
                onClick={() => {
                  threadParentIdRef.current = null;
                  setThreadParent(null);
                  setThreadReplies([]);
                }}
                className="text-xs text-slate-500 hover:text-slate-800"
              >
                Đóng
              </button>
            </div>
            <div className="mt-2 rounded bg-white p-2 text-xs text-slate-800">
              <span className="font-semibold">{threadParent.senderDisplayName}: </span>
              <span>{threadParent.deletedAt ? "Tin nhắn đã bị xoá" : threadParent.content}</span>
            </div>
            <div data-testid="thread-reply-list" className="my-2 flex-1 space-y-2 overflow-y-auto">
              {threadReplies.map((r) => (
                <div key={r.id} className="rounded bg-white p-2 text-xs">
                  <div className="font-semibold text-slate-700">{r.senderDisplayName}</div>
                  <div className="mt-0.5 text-slate-900">
                    {r.deletedAt ? (
                      <span className="italic text-slate-400">Tin nhắn đã bị xoá</span>
                    ) : (
                      r.content
                    )}
                  </div>
                </div>
              ))}
            </div>
            <form
              onSubmit={(e) => void handleSendThreadReply(e)}
              className="space-y-2 border-t pt-2"
            >
              <input
                name="threadReplyInput"
                type="text"
                value={threadInput}
                onChange={(e) => setThreadInput(e.target.value)}
                placeholder="Trả lời trong thread..."
                className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              />
              <label className="flex items-center gap-1 text-[11px] text-slate-600">
                <input
                  type="checkbox"
                  checked={threadAlsoChannel}
                  onChange={(e) => setThreadAlsoChannel(e.target.checked)}
                />
                Cũng gửi lên kênh
              </label>
              <button
                type="submit"
                disabled={threadInput.trim().length === 0}
                className="w-full rounded bg-slate-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
              >
                Gửi trả lời
              </button>
            </form>
          </aside>
        ) : null}
      </div>
    </main>
  );
}
