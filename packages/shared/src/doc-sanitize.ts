const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/**
 * Kiểm tra URI hợp lệ cho liên kết trong tài liệu cộng tác (Strict Protocol Allowlist).
 * Chặn `javascript:`, `data:`, `vbscript:`, protocol-relative `//`, và kỹ thuật chèn ký tự điều khiển.
 */
export function isAllowedDocLinkUrl(raw: string): boolean {
  const cleaned = Array.from(raw)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code > 32 && code !== 127;
    })
    .join("");
  if (!cleaned) return false;
  if (cleaned.startsWith("/")) {
    return !cleaned.startsWith("//");
  }
  const colonIdx = cleaned.indexOf(":");
  const slashIdx = cleaned.search(/[/?#]/);
  if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
    const scheme = cleaned.slice(0, colonIdx + 1).toLowerCase();
    return ALLOWED_LINK_PROTOCOLS.has(scheme);
  }
  try {
    const parsed = new URL(cleaned);
    return ALLOWED_LINK_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

const BLOCKED_TAGS_WITH_BODY =
  /<\s*(script|style|iframe|object|embed|svg|math|template|noscript)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi;
const BLOCKED_VOID_OR_OPEN_TAGS =
  /<\s*\/?\s*(script|style|iframe|object|embed|svg|math|template|noscript|img|base|meta|link|form|input|button)\b[^>]*>/gi;
const EVENT_HANDLER_ATTR = /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const DANGEROUS_ATTR_VALUE =
  /\s+(href|src|xlink:href|formaction|action)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

/**
 * Làm sạch HTML trước khi dán vào TipTap/ProseMirror:
 * loại bỏ thẻ thực thi (`<script>`, `<svg>`, `<iframe>`, `<img>`...), event handler `on*`,
 * và mọi `href`/`src` ngoài allowlist `http:`, `https:`, `mailto:`, `/`.
 */
export function sanitizePastedDocHtml(html: string): string {
  let out = html
    .replace(BLOCKED_TAGS_WITH_BODY, "")
    .replace(BLOCKED_VOID_OR_OPEN_TAGS, "")
    .replace(EVENT_HANDLER_ATTR, "");

  out = out.replace(
    DANGEROUS_ATTR_VALUE,
    (_full, attrName: string, qDouble?: string, qSingle?: string, qBare?: string) => {
      const value = qDouble ?? qSingle ?? qBare ?? "";
      if (isAllowedDocLinkUrl(value)) {
        const safeEscaped = value.replace(/"/g, "&quot;");
        return ` ${attrName}="${safeEscaped}"`;
      }
      return "";
    },
  );

  return out;
}

export const ALLOWED_DOC_XML_NODE_NAMES = new Set([
  "doc",
  "default",
  "paragraph",
  "heading",
  "bulletlist",
  "orderedlist",
  "listitem",
  "blockquote",
  "codeblock",
  "horizontalrule",
  "hardbreak",
]);

export const ALLOWED_DOC_TEXT_FORMAT_KEYS = new Set(["bold", "italic", "strike", "code", "link"]);

export const ALLOWED_DOC_ELEMENT_ATTRS = new Set(["level", "start", "language", "class", "dir"]);

export interface YjsDecodedStructLike {
  parentSub?: string | null;
  content?: {
    type?: { nodeName?: string | null };
    key?: string;
    value?: unknown;
    arr?: unknown[];
  };
}

/**
 * Kiểm tra payload Yjs update thô (trước khi apply vào Y.Doc server) nhằm chặn XSS qua CRDT:
 * - Chặn Y.XmlElement ngoài schema TipTap cho phép (ví dụ `script`, `svg`, `img`, `iframe`).
 * - Chặn mọi mark/attribute sự kiện `on*`, `style`, `srcdoc`, hoặc mark ngoài schema.
 * - Kiểm tra `link.href` / `href` / `src` phải qua allowlist `isAllowedDocLinkUrl`.
 */
export function findUnsafeYjsUpdateReason(
  decodeUpdateFn: (update: Uint8Array) => { structs: readonly unknown[] },
  payload: Uint8Array,
): string | null {
  if (payload.byteLength === 0) return null;
  const decoded = decodeUpdateFn(payload);
  for (const rawItem of decoded.structs) {
    const item = rawItem as YjsDecodedStructLike;
    const content = item.content;
    const nodeName = content?.type?.nodeName;
    if (typeof nodeName === "string" && !ALLOWED_DOC_XML_NODE_NAMES.has(nodeName.toLowerCase())) {
      return `disallowed_xml_node:${nodeName}`;
    }

    if (typeof content?.key === "string") {
      const formatKey = content.key.toLowerCase();
      if (!ALLOWED_DOC_TEXT_FORMAT_KEYS.has(formatKey)) {
        return `disallowed_text_mark:${content.key}`;
      }
      if (formatKey === "link" && content.value !== null && content.value !== undefined) {
        const href =
          typeof content.value === "object" && content.value !== null
            ? (content.value as { href?: unknown }).href
            : content.value;
        if (typeof href !== "string" || !isAllowedDocLinkUrl(href)) {
          return "unsafe_link_href";
        }
      }
    }

    if (typeof item.parentSub === "string" && item.parentSub.length > 0) {
      const attrKey = item.parentSub.toLowerCase();
      if (/^on[a-z0-9_-]*$/.test(attrKey) || attrKey === "srcdoc" || attrKey === "style") {
        return `unsafe_attr:${item.parentSub}`;
      }
      if (attrKey === "href" || attrKey === "src" || attrKey === "xlink:href") {
        const values = Array.isArray(content?.arr) ? content.arr : [];
        for (const v of values) {
          if (v !== null && (typeof v !== "string" || !isAllowedDocLinkUrl(v))) {
            return `unsafe_uri_attr:${item.parentSub}`;
          }
        }
      } else if (!ALLOWED_DOC_ELEMENT_ATTRS.has(attrKey)) {
        return `disallowed_xml_attr:${item.parentSub}`;
      }
    }
  }
  return null;
}

/**
 * Làm sạch URI cho lớp render phía trình duyệt (không tin tưởng dữ liệu đã lưu trong CRDT).
 */
export function sanitizeRenderDocHref(raw: unknown): string {
  if (typeof raw === "string" && isAllowedDocLinkUrl(raw)) {
    return raw;
  }
  return "#blocked-unsafe-uri";
}

/**
 * Hợp nhất danh sách lớn Yjs update theo cây lô (mặc định 250 phần tử/lô) để tránh độ phức tạp O(K^2)
 * khi gọi `Y.mergeUpdates` phẳng trên hàng chục nghìn cập nhật chưa nén.
 */
export function mergeUpdatesInChunks(
  updates: readonly Uint8Array[],
  mergeBatch: (batch: Uint8Array[]) => Uint8Array,
  chunkSize = 250,
): Uint8Array {
  if (updates.length === 0) return new Uint8Array(0);
  if (updates.length === 1) return updates[0]!;
  let current: Uint8Array[] = Array.from(updates);
  while (current.length > chunkSize) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < current.length; i += chunkSize) {
      const slice = current.slice(i, i + chunkSize);
      next.push(slice.length === 1 ? slice[0]! : mergeBatch(slice));
    }
    current = next;
  }
  return current.length === 1 ? current[0]! : mergeBatch(current);
}

const WIKI_LINK_HREF_RE =
  /(?:\/wiki\/(?:pages\/)?|wiki:\/\/|\[\[)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** Trích danh sách `document_id` trang wiki đích từ URL link hoặc văn bản `[[uuid]]` / `/wiki/<uuid>`. */
export function extractWikiLinkTargetIdsFromString(input: string, selfDocId?: string): string[] {
  if (!input) return [];
  const found = new Set<string>();
  const re = new RegExp(WIKI_LINK_HREF_RE.source, "gi");
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const id = match[1]!.toLowerCase();
    if (!selfDocId || id !== selfDocId.toLowerCase()) {
      found.add(id);
    }
  }
  return Array.from(found);
}
