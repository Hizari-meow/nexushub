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
