"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  ChannelReorderBuffer,
  createWsHeartbeatWatchdog,
  WS_HEARTBEAT_INTERVAL_MS,
  type ChatMessageItem,
  type WorkspaceRole,
} from "@nexushub/shared";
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

interface PendingOutgoing {
  clientMessageId: string;
  channelId: string;
  content: string;
  status: "sending" | "sent" | "failed";
  seq?: number;
}

export default function WorkspaceDetailPage() {
  const params = useParams<{ workspaceId: string }>();
  const router = useRouter();
  const workspaceId = params.workspaceId;

  const [workspace, setWorkspace] = useState<WorkspaceDetail | null>(null);
  const [joinedChannels, setJoinedChannels] = useState<ChannelItem[]>([]);
  const [browseChannels, setBrowseChannels] = useState<ChannelItem[]>([]);
  const [members, setMembers] = useState<MemberItem[]>([]);
  const [activeChannelId, setActiveChannelId] = useState<string | null>(null);

  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [nextBeforeSeq, setNextBeforeSeq] = useState<number | null>(null);
  const [pendingOutgoing, setPendingOutgoing] = useState<PendingOutgoing[]>([]);

  const [messageInput, setMessageInput] = useState("");
  const [newChannelName, setNewChannelName] = useState("");
  const [newChannelType, setNewChannelType] = useState<"PUBLIC" | "PRIVATE">("PUBLIC");
  const [inviteToken, setInviteToken] = useState<string | null>(null);
  const [inviteRole, setInviteRole] = useState<"MEMBER" | "ADMIN" | "GUEST">("MEMBER");
  const [wsStatus, setWsStatus] = useState<"connecting" | "connected" | "disconnected">(
    "disconnected",
  );
  const [error, setError] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const bufferRef = useRef<ChannelReorderBuffer>(new ChannelReorderBuffer());
  const activeChannelRef = useRef<string | null>(null);
  const ackTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const syncMessagesFromBuffer = useCallback(() => {
    const ordered = [...bufferRef.current.getMessages()];
    setMessages(ordered);
    const confirmedClientIds = new Set(ordered.map((m) => m.clientMessageId));
    setPendingOutgoing((prev) => prev.filter((p) => !confirmedClientIds.has(p.clientMessageId)));
  }, []);

  const catchUpAfterSeq = useCallback(
    async (channelId: string, afterSeq: number) => {
      try {
        const res = await apiRequest<{ items: ChatMessageItem[] }>(
          `/api/v1/workspaces/${workspaceId}/channels/${channelId}/messages?afterSeq=${afterSeq}&limit=100`,
        );
        if (activeChannelRef.current !== channelId) return;
        bufferRef.current.seed(res.items);
        syncMessagesFromBuffer();
      } catch {
        // Sẽ bù lại ở chu kỳ kế tiếp nếu đang offline
      }
    },
    [syncMessagesFromBuffer, workspaceId],
  );

  const loadChannels = useCallback(async () => {
    const chRes = await apiRequest<{
      channels: ChannelItem[];
      joined: ChannelItem[];
      browsePublic: ChannelItem[];
    }>(`/api/v1/workspaces/${workspaceId}/channels`);
    setJoinedChannels(chRes.joined);
    setBrowseChannels(chRes.browsePublic);
    if (!activeChannelRef.current && chRes.joined[0]) {
      activeChannelRef.current = chRes.joined[0].id;
      setActiveChannelId(chRes.joined[0].id);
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
        await loadChannels();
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
  }, [loadChannels, router, workspaceId]);

  // Nạp lịch sử ban đầu khi chọn kênh
  useEffect(() => {
    if (!activeChannelId) return;
    activeChannelRef.current = activeChannelId;
    bufferRef.current = new ChannelReorderBuffer();
    setMessages([]);
    setPendingOutgoing([]);

    let active = true;
    async function loadHistory() {
      try {
        const hist = await apiRequest<{
          items: ChatMessageItem[];
          hasMore: boolean;
          nextBeforeSeq: number | null;
        }>(`/api/v1/workspaces/${workspaceId}/channels/${activeChannelId}/messages?limit=30`);
        if (!active || activeChannelRef.current !== activeChannelId) return;
        bufferRef.current.seed(hist.items);
        syncMessagesFromBuffer();
        setHasMoreHistory(hist.hasMore);
        setNextBeforeSeq(hist.nextBeforeSeq);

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
  }, [activeChannelId, syncMessagesFromBuffer, workspaceId]);

  // Kết nối WebSocket qua One-time WS Ticket & tự nối lại kèm bù tin khi mất mạng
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
            if (env.type === "ws.ready" && activeChannelRef.current) {
              setWsStatus("connected");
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
                syncMessagesFromBuffer();
                if (gapAfterSeq !== null) {
                  void catchUpAfterSeq(msg.channelId, gapAfterSeq);
                }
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
  }, [catchUpAfterSeq, syncMessagesFromBuffer, workspace]);

  function dispatchChatMessage(channelId: string, content: string, clientMessageId: string) {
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
        payload: { channelId, clientMessageId, content },
      }),
    );
  }

  function handleSendMessage(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const content = messageInput.trim();
    if (!content || !activeChannelId) return;
    setMessageInput("");
    dispatchChatMessage(activeChannelId, content, crypto.randomUUID());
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
    bufferRef.current.seed(hist.items);
    syncMessagesFromBuffer();
    setHasMoreHistory(hist.hasMore);
    setNextBeforeSeq(hist.nextBeforeSeq);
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

  return (
    <main className="mx-auto flex min-h-screen max-w-5xl flex-col gap-4 px-6 py-6">
      <header className="flex items-center justify-between border-b border-slate-200 pb-4">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wide text-blue-600">
            Workspace · {workspace.myRole} · WS: {wsStatus}
          </p>
          <h1 className="text-2xl font-bold text-slate-900">{workspace.name}</h1>
        </div>
        <div className="flex items-center gap-3">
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

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <aside className="space-y-4 rounded-lg border border-slate-200 bg-slate-50 p-4">
          <section>
            <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Kênh đã tham gia ({joinedChannels.length})
            </h2>
            <ul className="mt-2 space-y-1">
              {joinedChannels.map((ch) => (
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
                    <span>#{ch.name}</span>
                    <span className="text-[11px] opacity-80">{ch.type}</span>
                  </button>
                </li>
              ))}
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

        <section className="flex h-[540px] flex-col rounded-lg border border-slate-200 bg-white p-4 md:col-span-2">
          <div className="flex items-center justify-between border-b border-slate-200 pb-2">
            <h2 className="text-base font-semibold text-slate-900">
              {activeChannel ? `#${activeChannel.name}` : "Chọn kênh để chat"}
            </h2>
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

          <div data-testid="chat-message-list" className="my-3 flex-1 space-y-2 overflow-y-auto">
            {messages.map((msg) => (
              <div
                key={msg.id}
                data-seq={msg.seq}
                className="rounded-md bg-slate-50 px-3 py-2 text-sm"
              >
                <div className="flex items-center justify-between text-xs text-slate-500">
                  <span className="font-semibold text-slate-800">{msg.senderDisplayName}</span>
                  <span>#{msg.seq}</span>
                </div>
                <p className="mt-1 text-slate-900">{msg.content}</p>
              </div>
            ))}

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
      </div>
    </main>
  );
}
