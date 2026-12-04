import { z } from "zod";

export const MAX_SEARCH_QUERY_CHARS = 200;
export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 50;
export const MAX_SEARCH_FETCH_ROUNDS = 3;

export const SearchEntityTypeSchema = z.enum([
  "ALL",
  "MESSAGE",
  "WIKI_PAGE",
  "DOC",
  "CHANNEL",
  "MEMBER",
]);
export type SearchEntityType = z.infer<typeof SearchEntityTypeSchema>;

export const SearchResultKindSchema = z.enum(["MESSAGE", "WIKI_PAGE", "DOC", "CHANNEL", "MEMBER"]);
export type SearchResultKind = z.infer<typeof SearchResultKindSchema>;

export interface SearchHighlightSegment {
  text: string;
  match: boolean;
}

export interface SearchResultItem {
  id: string;
  entityId: string;
  kind: SearchResultKind;
  title: string;
  titleSegments: SearchHighlightSegment[];
  titleHtml: string;
  snippetSegments: SearchHighlightSegment[];
  snippetHtml: string;
  channelId: string | null;
  channelName: string | null;
  spaceId: string | null;
  spaceName: string | null;
  seq: number | null;
  isArchived: boolean;
  updatedAt: string;
}

export interface SearchResponseDto {
  items: SearchResultItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : input[i];
  }
  return out;
}

/**
 * Chuẩn hoá tiếng Việt phục vụ chỉ mục & truy vấn không dấu:
 * - Chuyển đ -> d, Đ -> D (vì chuẩn Unicode NFD không tách chữ đ/Đ)
 * - Tách tổ hợp dấu NFD và loại bỏ dấu thanh/mũ [\u0300-\u036f]
 * - Loại bỏ ký tự điều khiển và gộp khoảng trắng.
 */
export function foldVietnameseSearchText(input: string): string {
  return stripControlChars(input)
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Làm sạch chuỗi truy vấn đầu vào từ người dùng (cắt khoảng trắng thừa, bỏ ký tự điều khiển).
 */
export function normalizeUserSearchQuery(raw: string): string {
  return stripControlChars(raw).replace(/\s+/g, " ").trim();
}

export function escapeHtmlStrict(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Chuyển chuỗi có cặp sentinel nội bộ (do server sinh ngẫu nhiên mỗi tiến trình khi gọi Meilisearch)
 * thành mảng đoạn văn bản an toàn `SearchHighlightSegment[]` và HTML chỉ chứa duy nhất thẻ `<mark>...</mark>` không thuộc tính.
 * Mọi thẻ HTML/XSS trong nội dung gốc (`<script>`, `<img onerror=...>`, `<mark onclick=...>`) đều bị escape 100%.
 */
function sliceSegmentsWindow(
  segments: SearchHighlightSegment[],
  maxChars: number,
): SearchHighlightSegment[] {
  const totalLen = segments.reduce((sum, seg) => sum + seg.text.length, 0);
  if (totalLen <= maxChars) return segments;

  // Neo cửa sổ ~48 ký tự trước đoạn khớp đầu tiên để giữ ngữ cảnh khi tắt crop phía Meilisearch
  let offset = 0;
  let firstMatchOffset = -1;
  for (const seg of segments) {
    if (seg.match) {
      firstMatchOffset = offset;
      break;
    }
    offset += seg.text.length;
  }

  const windowStart = firstMatchOffset > 48 ? firstMatchOffset - 48 : 0;
  const windowEnd = Math.min(totalLen, windowStart + maxChars);

  const sliced: SearchHighlightSegment[] = [];
  if (windowStart > 0) {
    sliced.push({ text: "…", match: false });
  }

  let cursor = 0;
  for (const seg of segments) {
    const segEnd = cursor + seg.text.length;
    if (segEnd > windowStart && cursor < windowEnd) {
      let localStart = Math.max(0, windowStart - cursor);
      let localEnd = Math.min(seg.text.length, windowEnd - cursor);
      if (localStart > 0 && localStart < seg.text.length) {
        const code = seg.text.charCodeAt(localStart);
        if (code >= 0xdc00 && code <= 0xdfff) {
          localStart += 1;
        }
      }
      if (localEnd > 0 && localEnd < seg.text.length) {
        const prevCode = seg.text.charCodeAt(localEnd - 1);
        if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
          localEnd -= 1;
        }
      }
      const part = seg.text.slice(localStart, Math.max(localStart, localEnd));
      if (part.length > 0) {
        const prev = sliced[sliced.length - 1];
        if (prev && prev.match === seg.match) {
          prev.text += part;
        } else {
          sliced.push({ text: part, match: seg.match });
        }
      }
    }
    cursor = segEnd;
  }

  if (windowEnd < totalLen) {
    const prev = sliced[sliced.length - 1];
    if (prev && !prev.match) {
      prev.text += "…";
    } else {
      sliced.push({ text: "…", match: false });
    }
  }
  return sliced;
}

export function parseSentinelHighlight(
  formattedText: string,
  openSentinel: string,
  closeSentinel: string,
  maxChars?: number,
): { segments: SearchHighlightSegment[]; safeHtml: string } {
  if (!formattedText) {
    return { segments: [], safeHtml: "" };
  }
  const segments: SearchHighlightSegment[] = [];
  let cursor = 0;

  while (cursor < formattedText.length) {
    const openIdx = formattedText.indexOf(openSentinel, cursor);
    if (openIdx === -1) {
      const rest = formattedText.slice(cursor);
      if (rest.length > 0) {
        segments.push({ text: rest.replaceAll(closeSentinel, ""), match: false });
      }
      break;
    }

    if (openIdx > cursor) {
      segments.push({
        text: formattedText.slice(cursor, openIdx).replaceAll(closeSentinel, ""),
        match: false,
      });
    }

    const contentStart = openIdx + openSentinel.length;
    const closeIdx = formattedText.indexOf(closeSentinel, contentStart);
    if (closeIdx === -1) {
      // Nếu thiếu sentinel đóng thì coi phần còn lại là chữ thường an toàn
      const tail = formattedText.slice(contentStart).replaceAll(openSentinel, "");
      if (tail.length > 0) {
        segments.push({ text: tail, match: false });
      }
      break;
    }

    const matchedText = formattedText.slice(contentStart, closeIdx).replaceAll(openSentinel, "");
    if (matchedText.length > 0) {
      segments.push({ text: matchedText, match: true });
    }
    cursor = closeIdx + closeSentinel.length;
  }

  // Gộp các đoạn cùng trạng thái liên tiếp
  const merged: SearchHighlightSegment[] = [];
  for (const seg of segments) {
    if (!seg.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.match === seg.match) {
      prev.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }

  const finalSegments =
    typeof maxChars === "number" && maxChars > 0 ? sliceSegmentsWindow(merged, maxChars) : merged;

  const safeHtml = finalSegments
    .map((seg) =>
      seg.match ? `<mark>${escapeHtmlStrict(seg.text)}</mark>` : escapeHtmlStrict(seg.text),
    )
    .join("");

  return { segments: finalSegments, safeHtml };
}

/**
 * Highlight cục bộ không phụ thuộc Meilisearch (dùng cho kết quả khớp trên trường `*_folded`
 * khi bản gốc có dấu còn câu truy vấn không dấu, hoặc cho nhánh tìm trang ARCHIVED trong PostgreSQL).
 */
export function buildFoldedAwareHighlight(
  rawText: string,
  rawQuery: string,
  maxChars = 220,
): { segments: SearchHighlightSegment[]; safeHtml: string } {
  const cleanText = stripControlChars(rawText).replace(/\s+/g, " ").trim();
  if (!cleanText) {
    return { segments: [], safeHtml: "" };
  }

  const queryTokens = Array.from(
    new Set(
      foldVietnameseSearchText(rawQuery)
        .split(" ")
        .map((t) => t.trim())
        .filter((t) => t.length >= 2),
    ),
  ).sort((a, b) => b.length - a.length);

  if (queryTokens.length === 0) {
    const clipped = cleanText.length > maxChars ? `${cleanText.slice(0, maxChars)}…` : cleanText;
    return {
      segments: [{ text: clipped, match: false }],
      safeHtml: escapeHtmlStrict(clipped),
    };
  }

  // Xây dựng bảng ánh xạ từng ký tự của chuỗi không dấu về chỉ số gốc trên cleanText
  let foldedChars = "";
  const foldedToRawStart: number[] = [];
  const foldedToRawEnd: number[] = [];

  for (let i = 0; i < cleanText.length;) {
    const cp = cleanText.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const nextIdx = i + ch.length;
    const foldedCh = ch
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    for (let k = 0; k < foldedCh.length; k++) {
      foldedChars += foldedCh[k];
      foldedToRawStart.push(i);
      foldedToRawEnd.push(nextIdx);
    }
    i = nextIdx;
  }

  const matchMask = new Uint8Array(cleanText.length);
  let firstMatchRawIdx = -1;

  for (const token of queryTokens) {
    let searchFrom = 0;
    while (searchFrom <= foldedChars.length - token.length) {
      const idx = foldedChars.indexOf(token, searchFrom);
      if (idx === -1) break;
      const beforeOk = idx === 0 || !/[a-z0-9]/.test(foldedChars[idx - 1]!);
      const afterIdx = idx + token.length;
      const afterOk = afterIdx >= foldedChars.length || !/[a-z0-9]/.test(foldedChars[afterIdx]!);
      if (beforeOk && afterOk) {
        const rStart = foldedToRawStart[idx]!;
        const rEnd = foldedToRawEnd[afterIdx - 1]!;
        if (firstMatchRawIdx === -1 || rStart < firstMatchRawIdx) {
          firstMatchRawIdx = rStart;
        }
        for (let r = rStart; r < rEnd; r++) {
          matchMask[r] = 1;
        }
      }
      searchFrom = idx + 1;
    }
  }

  let windowStart = 0;
  let windowEnd = cleanText.length;
  if (cleanText.length > maxChars) {
    const anchor = firstMatchRawIdx >= 0 ? firstMatchRawIdx : 0;
    windowStart = Math.max(0, anchor - 48);
    if (windowStart > 0) {
      const spaceIdx = cleanText.indexOf(" ", windowStart);
      if (spaceIdx !== -1 && spaceIdx < anchor) {
        windowStart = spaceIdx + 1;
      }
    }
    windowEnd = Math.min(cleanText.length, windowStart + maxChars);
  }

  const prefix = windowStart > 0 ? "…" : "";
  const suffix = windowEnd < cleanText.length ? "…" : "";
  const segments: SearchHighlightSegment[] = [];
  if (prefix) {
    segments.push({ text: prefix, match: false });
  }

  let curStart = windowStart;
  let curMatch = Boolean(matchMask[windowStart]);
  for (let i = windowStart + 1; i < windowEnd; i++) {
    const m = Boolean(matchMask[i]);
    if (m !== curMatch) {
      segments.push({ text: cleanText.slice(curStart, i), match: curMatch });
      curStart = i;
      curMatch = m;
    }
  }
  if (windowEnd > curStart) {
    segments.push({ text: cleanText.slice(curStart, windowEnd), match: curMatch });
  }
  if (suffix) {
    segments.push({ text: suffix, match: false });
  }

  // Gộp đoạn liền kề cùng loại
  const merged: SearchHighlightSegment[] = [];
  for (const s of segments) {
    if (!s.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.match === s.match) {
      prev.text += s.text;
    } else {
      merged.push({ ...s });
    }
  }

  const safeHtml = merged
    .map((seg) =>
      seg.match ? `<mark>${escapeHtmlStrict(seg.text)}</mark>` : escapeHtmlStrict(seg.text),
    )
    .join("");

  return { segments: merged, safeHtml };
}

export function encodeSearchCursor(rawOffset: number): string {
  if (!Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > 50_000) {
    throw new Error("Invalid search rawOffset");
  }
  return Buffer.from(JSON.stringify({ o: rawOffset }), "utf8").toString("base64url");
}

export function decodeSearchCursor(cursor: string): number | null {
  if (!cursor || cursor.length > 64) return null;
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as { o?: unknown };
    if (
      typeof parsed.o !== "number" ||
      !Number.isInteger(parsed.o) ||
      parsed.o < 0 ||
      parsed.o > 50_000
    ) {
      return null;
    }
    return parsed.o;
  } catch {
    return null;
  }
}
