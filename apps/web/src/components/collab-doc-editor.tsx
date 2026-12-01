"use client";

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCursor from "@tiptap/extension-collaboration-cursor";
import LinkExtension from "@tiptap/extension-link";
import * as Y from "yjs";
import { IndexeddbPersistence } from "y-indexeddb";
import * as syncProtocol from "y-protocols/sync";
import * as awarenessProtocol from "y-protocols/awareness";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import {
  isAllowedDocLinkUrl,
  sanitizePastedDocHtml,
  sanitizeRenderDocHref,
  type DocRole,
} from "@nexushub/shared";
import { apiRequest, ensureAccessToken } from "../lib/api-client";

const SafeLinkExtension = LinkExtension.extend({
  renderHTML({ HTMLAttributes }) {
    const safeHref = sanitizeRenderDocHref(HTMLAttributes.href);
    return [
      "a",
      {
        ...HTMLAttributes,
        href: safeHref,
        rel: "noopener noreferrer nofollow",
      },
      0,
    ];
  },
});

const DOC_MSG_SYNC = 0;
const DOC_MSG_AWARENESS = 1;
const DOC_MSG_ACK = 2;
const DOC_MSG_FLUSH = 3;
const DOC_MSG_CTRL = 99;

export type DocSyncStatus =
  "connecting" | "synced" | "syncing" | "offline" | "reconnecting" | "revoked";

export interface AwarenessPeerBadge {
  clientId: number;
  name: string;
  color: string;
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = window.atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

function colorForUser(seed: string): string {
  const palette = ["#2563eb", "#059669", "#d97706", "#db2777", "#7c3aed", "#0891b2"];
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length] ?? "#2563eb";
}

function buildCursorLabel(user: Record<string, unknown>): HTMLElement {
  const cursor = document.createElement("span");
  cursor.classList.add("collaboration-cursor__caret");
  const safeColor =
    typeof user.color === "string" && /^#[0-9a-fA-F]{6}$/.test(user.color) ? user.color : "#2563eb";
  cursor.style.borderColor = safeColor;

  const label = document.createElement("span");
  label.classList.add("collaboration-cursor__label");
  label.style.backgroundColor = safeColor;
  label.textContent = typeof user.name === "string" ? user.name : "Ẩn danh";
  cursor.appendChild(label);
  return cursor;
}

export interface CollabDocEditorProps {
  docId: string;
  initialStateBase64: string;
  initialRole: DocRole;
  displayName: string;
  flushRef?: MutableRefObject<(() => Promise<void>) | null>;
  onRoleChanged: (newRole: DocRole) => void;
  onAccessRevoked: () => void;
}

export function CollabDocEditor({
  docId,
  initialStateBase64,
  initialRole,
  displayName,
  flushRef,
  onRoleChanged,
  onAccessRevoked,
}: CollabDocEditorProps) {
  const [role, setRole] = useState<DocRole>(initialRole);
  const roleRef = useRef<DocRole>(initialRole);
  const canEdit = role === "OWNER" || role === "EDITOR";
  const canEditRef = useRef<boolean>(canEdit);

  const [syncStatus, setSyncStatus] = useState<DocSyncStatus>("connecting");
  const [peers, setPeers] = useState<AwarenessPeerBadge[]>([]);
  const [warning, setWarning] = useState<string | null>(null);
  const [linkInput, setLinkInput] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);

  const ydoc = useMemo(() => new Y.Doc(), [docId]);
  const awareness = useMemo(() => new awarenessProtocol.Awareness(ydoc), [ydoc]);
  const userColor = useMemo(() => colorForUser(displayName || docId), [displayName, docId]);
  const cursorProvider = useMemo(() => ({ awareness }), [awareness]);

  useEffect(() => {
    setRole(initialRole);
    roleRef.current = initialRole;
    canEditRef.current = initialRole === "OWNER" || initialRole === "EDITOR";
  }, [initialRole]);

  const editor = useEditor(
    {
      immediatelyRender: false,
      editable: canEdit,
      extensions: [
        StarterKit.configure({
          history: false,
        }),
        Collaboration.configure({
          document: ydoc,
        }),
        CollaborationCursor.configure({
          provider: cursorProvider,
          user: { name: displayName, color: userColor },
          render: buildCursorLabel,
        }),
        SafeLinkExtension.configure({
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
          protocols: ["http", "https", "mailto"],
          validate: isAllowedDocLinkUrl,
          isAllowedUri: (url) => isAllowedDocLinkUrl(url),
          shouldAutoLink: (url) => isAllowedDocLinkUrl(url),
        }),
      ],
      editorProps: {
        attributes: {
          "data-testid": "doc-prosemirror-editor",
          class:
            "prose prose-slate max-w-none rounded-b-lg border border-t-0 border-slate-200 bg-white px-5 py-4 focus:outline-none",
        },
        transformPastedHTML: (html) => sanitizePastedDocHtml(html),
      },
    },
    [ydoc, cursorProvider, displayName, userColor],
  );

  useEffect(() => {
    if (editor && editor.isEditable !== canEdit) {
      editor.setEditable(canEdit);
    }
  }, [editor, canEdit]);

  useEffect(() => {
    if (initialStateBase64) {
      const initialBytes = base64ToUint8Array(initialStateBase64);
      if (initialBytes.byteLength > 2) {
        Y.applyUpdate(ydoc, initialBytes, "initial_db");
      }
    }
  }, [docId, initialStateBase64, ydoc]);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let localClockTarget = 0;
    const flushWaiters: Array<() => void> = [];

    if (flushRef) {
      flushRef.current = () =>
        new Promise<void>((resolve) => {
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            resolve();
            return;
          }
          const timer = setTimeout(resolve, 900);
          flushWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, DOC_MSG_FLUSH);
          ws.send(encoding.toUint8Array(enc));
        });
    }

    // Lưu cục bộ bằng y-indexeddb để giữ thay đổi offline & bù khi online
    const persistence = new IndexeddbPersistence(`nexushub-doc-${docId}`, ydoc);

    const refreshPeers = () => {
      const items: AwarenessPeerBadge[] = [];
      for (const [clientId, state] of awareness.getStates().entries()) {
        const u = (state as { user?: { name?: string; color?: string } }).user;
        if (u?.name) {
          items.push({
            clientId,
            name: u.name,
            color: u.color ?? "#2563eb",
          });
        }
      }
      setPeers(items);
    };

    awareness.setLocalStateField("user", { name: displayName, color: userColor });
    refreshPeers();

    const handleAwarenessUpdate = (
      { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
      origin: unknown,
    ) => {
      refreshPeers();
      if (origin === "remote" || !ws || ws.readyState !== WebSocket.OPEN) return;
      const changed = added.concat(updated, removed);
      const aUpdate = awarenessProtocol.encodeAwarenessUpdate(awareness, changed);
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, DOC_MSG_AWARENESS);
      encoding.writeVarUint8Array(enc, aUpdate);
      ws.send(encoding.toUint8Array(enc));
    };

    const handleDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (origin === "remote" || origin === "initial_db" || origin === persistence) {
        return;
      }
      const sv = Y.decodeStateVector(Y.encodeStateVector(ydoc));
      localClockTarget = sv.get(ydoc.clientID) ?? localClockTarget;

      if (!canEditRef.current) return;
      if (!navigator.onLine) {
        setSyncStatus("offline");
        return;
      }
      if (ws && ws.readyState === WebSocket.OPEN) {
        setSyncStatus("syncing");
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, DOC_MSG_SYNC);
        syncProtocol.writeUpdate(enc, update);
        ws.send(encoding.toUint8Array(enc));
      } else {
        setSyncStatus("reconnecting");
      }
    };

    awareness.on("update", handleAwarenessUpdate);
    ydoc.on("update", handleDocUpdate);

    async function connect() {
      if (cancelled) return;
      if (!navigator.onLine) {
        setSyncStatus("offline");
        return;
      }
      setSyncStatus((prev) => (prev === "revoked" ? "revoked" : "connecting"));
      try {
        const token = await ensureAccessToken();
        if (!token || cancelled) return;
        const [cfgRes, ticketRes] = await Promise.all([
          fetch("/api/runtime-config").then((r) => r.json() as Promise<{ wsUrl: string }>),
          apiRequest<{ ticket: string }>("/api/v1/ws-ticket", { method: "POST", token }),
        ]);
        if (cancelled) return;

        const socket = new WebSocket(
          `${cfgRes.wsUrl}/ws/docs/${encodeURIComponent(docId)}?ticket=${encodeURIComponent(ticketRes.ticket)}`,
        );
        socket.binaryType = "arraybuffer";
        ws = socket;

        socket.onopen = () => {
          if (cancelled) return;
          const aUpdate = awarenessProtocol.encodeAwarenessUpdate(awareness, [ydoc.clientID]);
          const aEnc = encoding.createEncoder();
          encoding.writeVarUint(aEnc, DOC_MSG_AWARENESS);
          encoding.writeVarUint8Array(aEnc, aUpdate);
          socket.send(encoding.toUint8Array(aEnc));
        };

        socket.onmessage = (event) => {
          if (cancelled || !(event.data instanceof ArrayBuffer)) return;
          const dec = decoding.createDecoder(new Uint8Array(event.data));
          const msgType = decoding.readVarUint(dec);

          if (msgType === DOC_MSG_SYNC) {
            const replyEnc = encoding.createEncoder();
            encoding.writeVarUint(replyEnc, DOC_MSG_SYNC);
            syncProtocol.readSyncMessage(dec, replyEnc, ydoc, "remote");
            if (
              canEditRef.current &&
              encoding.length(replyEnc) > 1 &&
              socket.readyState === WebSocket.OPEN
            ) {
              socket.send(encoding.toUint8Array(replyEnc));
            }
            return;
          }

          if (msgType === DOC_MSG_AWARENESS) {
            const update = decoding.readVarUint8Array(dec);
            awarenessProtocol.applyAwarenessUpdate(awareness, update, "remote");
            return;
          }

          if (msgType === DOC_MSG_ACK) {
            const svBytes = decoding.readVarUint8Array(dec);
            const serverSv = Y.decodeStateVector(svBytes);
            const acked = serverSv.get(ydoc.clientID) ?? 0;
            if (acked >= localClockTarget) {
              setSyncStatus("synced");
            }
            return;
          }

          if (msgType === DOC_MSG_CTRL) {
            const rawJson = decoding.readVarString(dec);
            const ctrl = JSON.parse(rawJson) as {
              kind?: string;
              role?: DocRole;
              newRole?: DocRole;
            };
            if (ctrl.kind === "DOC_READY" && ctrl.role) {
              roleRef.current = ctrl.role;
              canEditRef.current = ctrl.role === "OWNER" || ctrl.role === "EDITOR";
              setRole(ctrl.role);
              onRoleChanged(ctrl.role);
              // Chủ động gửi SyncStep1 để kéo mọi thay đổi từ Gateway + đẩy thay đổi offline nếu được sửa
              const enc = encoding.createEncoder();
              encoding.writeVarUint(enc, DOC_MSG_SYNC);
              syncProtocol.writeSyncStep1(enc, ydoc);
              socket.send(encoding.toUint8Array(enc));
              setSyncStatus(localClockTarget > 0 && canEditRef.current ? "syncing" : "synced");
              return;
            }
            if (ctrl.kind === "DOC_ROLE_CHANGED" && ctrl.newRole) {
              roleRef.current = ctrl.newRole;
              canEditRef.current = ctrl.newRole === "OWNER" || ctrl.newRole === "EDITOR";
              setRole(ctrl.newRole);
              onRoleChanged(ctrl.newRole);
              if (ctrl.newRole === "VIEWER" || ctrl.newRole === "COMMENTER") {
                setWarning("Quyền của bạn đã chuyển sang chỉ đọc.");
              }
              return;
            }
            if (ctrl.kind === "DOC_FLUSHED") {
              while (flushWaiters.length > 0) {
                flushWaiters.shift()?.();
              }
              return;
            }
            if (ctrl.kind === "DOC_ACCESS_REVOKED") {
              setSyncStatus("revoked");
              canEditRef.current = false;
              setRole("NONE");
              onRoleChanged("NONE");
              void persistence.clearData();
              onAccessRevoked();
              return;
            }
            if (
              ctrl.kind === "WRITE_REJECTED" ||
              ctrl.kind === "RATE_LIMITED" ||
              ctrl.kind === "FRAME_TOO_LARGE"
            ) {
              setWarning(`Thao tác bị từ chối: ${ctrl.kind}`);
            }
          }
        };

        socket.onclose = (ev) => {
          if (cancelled) return;
          if (ws === socket) ws = null;
          if (ev.code === 4003 && ev.reason === "DOC_ACCESS_REVOKED") {
            setSyncStatus("revoked");
            void persistence.clearData();
            onAccessRevoked();
            return;
          }
          setSyncStatus(navigator.onLine ? "reconnecting" : "offline");
          if (navigator.onLine) {
            reconnectTimer = setTimeout(() => void connect(), 500);
          }
        };
      } catch {
        if (!cancelled) {
          setSyncStatus(navigator.onLine ? "reconnecting" : "offline");
          reconnectTimer = setTimeout(() => void connect(), 800);
        }
      }
    }

    const handleOnline = () => {
      if (!cancelled) void connect();
    };
    const handleOffline = () => {
      setSyncStatus("offline");
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    void connect();

    return () => {
      cancelled = true;
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      awareness.off("update", handleAwarenessUpdate);
      ydoc.off("update", handleDocUpdate);
      try {
        ws?.close(1000, "UNMOUNT");
      } catch {
        // ignore
      }
      void persistence.destroy();
    };
  }, [awareness, displayName, docId, onAccessRevoked, onRoleChanged, userColor, ydoc]);

  function handleInsertSafeLink() {
    setLinkError(null);
    const trimmed = linkInput.trim();
    if (!isAllowedDocLinkUrl(trimmed)) {
      setLinkError(
        "URL bị chặn: chỉ cho phép http:, https:, mailto: hoặc đường dẫn bắt đầu bằng /.",
      );
      return;
    }
    if (!editor) return;
    const { empty } = editor.state.selection;
    if (empty) {
      editor
        .chain()
        .focus()
        .insertContent({
          type: "text",
          text: trimmed,
          marks: [{ type: "link", attrs: { href: trimmed } }],
        })
        .run();
    } else {
      editor.chain().focus().extendMarkRange("link").setLink({ href: trimmed }).run();
    }
    setLinkInput("");
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-lg border border-slate-200 bg-slate-50 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            data-testid="doc-sync-status"
            className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
              syncStatus === "synced"
                ? "bg-emerald-100 text-emerald-800"
                : syncStatus === "offline"
                  ? "bg-amber-100 text-amber-800"
                  : syncStatus === "revoked"
                    ? "bg-red-100 text-red-800"
                    : "bg-blue-100 text-blue-800"
            }`}
          >
            Trạng thái: {syncStatus}
          </span>
          <span
            data-testid="doc-role-badge"
            className="rounded bg-slate-200 px-2 py-0.5 text-xs font-medium text-slate-800"
          >
            Vai trò: {role}
          </span>
          {!canEdit ? (
            <span
              data-testid="doc-readonly-banner"
              className="rounded bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900"
            >
              Chế độ chỉ đọc (không thể chỉnh sửa)
            </span>
          ) : null}
        </div>

        <div data-testid="doc-presence-list" className="flex flex-wrap items-center gap-1.5">
          {peers.map((p) => (
            <span
              key={p.clientId}
              className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-xs text-slate-700 ring-1 ring-slate-200"
            >
              <span
                className="inline-block h-2 w-2 rounded-full"
                style={{ backgroundColor: p.color }}
              />
              {p.name}
            </span>
          ))}
        </div>
      </div>

      {warning ? (
        <p role="alert" className="rounded bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {warning}
        </p>
      ) : null}

      {canEdit && editor ? (
        <div className="flex flex-wrap items-center gap-1.5 border-x border-slate-200 bg-white px-3 py-2 text-xs">
          <button
            type="button"
            onClick={() => editor.chain().focus().toggleBold().run()}
            className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-100"
          >
            B
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().toggleItalic().run()}
            className="rounded border border-slate-200 px-2 py-1 italic hover:bg-slate-100"
          >
            I
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
            className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-100"
          >
            H2
          </button>
          <button
            type="button"
            onClick={() => editor.chain().focus().toggleBulletList().run()}
            className="rounded border border-slate-200 px-2 py-1 hover:bg-slate-100"
          >
            List
          </button>
          <div className="ml-auto flex items-center gap-1.5">
            <input
              data-testid="doc-link-input"
              type="text"
              value={linkInput}
              onChange={(e) => setLinkInput(e.target.value)}
              placeholder="https://... hoặc /..."
              className="rounded border border-slate-300 px-2 py-1 text-xs"
            />
            <button
              data-testid="doc-insert-link-btn"
              type="button"
              onClick={handleInsertSafeLink}
              className="rounded bg-slate-800 px-2.5 py-1 text-xs text-white hover:bg-slate-700"
            >
              Chèn link
            </button>
          </div>
        </div>
      ) : null}

      {linkError ? (
        <p
          data-testid="doc-link-error"
          role="alert"
          className="rounded bg-red-50 px-3 py-1.5 text-xs text-red-700"
        >
          {linkError}
        </p>
      ) : null}

      <EditorContent editor={editor} />
    </div>
  );
}
