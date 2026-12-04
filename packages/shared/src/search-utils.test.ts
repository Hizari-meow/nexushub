import { describe, expect, it } from "vitest";
import {
  buildFoldedAwareHighlight,
  decodeSearchCursor,
  encodeSearchCursor,
  foldVietnameseSearchText,
  INDEPENDENT_VN_CORPUS_DOCS,
  INDEPENDENT_VN_QUERY_CASES,
  normalizeUserSearchQuery,
  parseSentinelHighlight,
} from "./index.js";

describe("GĐ5 Search Shared Utilities (Vietnamese Folding, Safe XSS Highlight, Cursor & Corpus)", () => {
  it("folds Vietnamese đ/Đ and all vowel/tone diacritics deterministically", () => {
    expect(foldVietnameseSearchText("Đường dẫn đồng bộ dữ liệu đa chiều")).toBe(
      "duong dan dong bo du lieu da chieu",
    );
    expect(foldVietnameseSearchText("  Kiểm\u0000soát\n\ttruy cập   HÀNG ĐỢI ")).toBe(
      "kiem soat truy cap hang doi",
    );
    expect(normalizeUserSearchQuery("  \u0000\u0007tìm\u001fkiếm\u007f   \uFFFD  ")).toBe(
      "tìm kiếm \uFFFD",
    );
    expect(normalizeUserSearchQuery("\u0000\u0001\t\n\u001f")).toBe("");
  });

  it("escapes hostile XSS HTML/attributes while allowing only bare <mark> tags in sentinel highlight", () => {
    const open = "__NH_OPEN_9f3a__";
    const close = "__NH_CLOSE_9f3a__";
    const malicious = `<img src=x onerror=alert(1)> ${open}Báo cáo <script>evil()</script>${close} & <mark onclick="steal()">giả mạo</mark>`;
    const { segments, safeHtml } = parseSentinelHighlight(malicious, open, close);

    expect(safeHtml).not.toContain("<img");
    expect(safeHtml).not.toContain("<script");
    expect(safeHtml).not.toContain("<mark onclick");
    // Mọi thẻ HTML trong chuỗi đầu ra chỉ được phép là đúng `<mark>` hoặc `</mark>` trần không thuộc tính
    expect(safeHtml.match(/<[^>]*>/g)).toEqual(["<mark>", "</mark>"]);
    expect(safeHtml).toBe(
      `&lt;img src=x onerror=alert(1)&gt; <mark>Báo cáo &lt;script&gt;evil()&lt;/script&gt;</mark> &amp; &lt;mark onclick=&quot;steal()&quot;&gt;giả mạo&lt;/mark&gt;`,
    );
    expect(segments.filter((s) => s.match).map((s) => s.text)).toEqual([
      "Báo cáo <script>evil()</script>",
    ]);
  });

  it("crops long highlighted text around the first sentinel match cleanly without breaking XSS escaping", () => {
    const open = "__NH_OPEN_crop__";
    const close = "__NH_CLOSE_crop__";
    const longPrefix = "A ".repeat(80);
    const longSuffix = " B".repeat(80);
    const input = `${longPrefix}${open}từ khoá mục tiêu${close}${longSuffix}`;
    const { segments, safeHtml } = parseSentinelHighlight(input, open, close, 120);

    expect(safeHtml.startsWith("…")).toBe(true);
    expect(safeHtml.endsWith("…")).toBe(true);
    expect(safeHtml).toContain("<mark>từ khoá mục tiêu</mark>");
    expect(segments.reduce((n, s) => n + s.text.length, 0)).toBeLessThanOrEqual(124);
  });

  it("highlights accented Vietnamese words when searched with unaccented/d-stroke query and escapes XSS", () => {
    const raw = `Tài liệu <svg onload=alert(1)> hướng dẫn Đường dẫn cấu hình hệ thống nội bộ.`;
    const { segments, safeHtml } = buildFoldedAwareHighlight(raw, "duong dan cau hinh");

    expect(safeHtml).toContain("<mark>Đường</mark>");
    expect(safeHtml).toContain("<mark>dẫn</mark>");
    expect(safeHtml).toContain("<mark>cấu</mark>");
    expect(safeHtml).toContain("<mark>hình</mark>");
    expect(safeHtml).toContain("&lt;svg onload=alert(1)&gt;");
    expect(safeHtml).not.toContain("<svg");
    expect(segments.some((s) => s.match && s.text === "Đường")).toBe(true);
  });

  it("encodes and validates search pagination cursors strictly", () => {
    const c = encodeSearchCursor(60);
    expect(decodeSearchCursor(c)).toBe(60);
    expect(decodeSearchCursor("not-base64-json!!!")).toBeNull();
    expect(
      decodeSearchCursor(Buffer.from(JSON.stringify({ o: -5 })).toString("base64url")),
    ).toBeNull();
    expect(
      decodeSearchCursor(Buffer.from(JSON.stringify({ o: 999999 })).toString("base64url")),
    ).toBeNull();
  });

  it("provides >= 20 independent out-of-corpus Vietnamese query test cases", () => {
    expect(INDEPENDENT_VN_QUERY_CASES.length).toBeGreaterThanOrEqual(20);
    const docKeys = new Set(INDEPENDENT_VN_CORPUS_DOCS.map((d) => d.key));
    for (const q of INDEPENDENT_VN_QUERY_CASES) {
      expect(docKeys.has(q.expectedDocKey)).toBe(true);
    }
  });

  it("never leaves orphan UTF-16 surrogates when cropping highlights near 4-byte emojis", () => {
    const prefix = "a".repeat(78);
    const text = `${prefix} 👍👍 ${"b".repeat(80)} __O__target__C__ tail`;
    const parsed = parseSentinelHighlight(text, "__O__", "__C__", { maxChars: 90 });
    const joined = parsed.segments.map((s) => s.text).join("");
    expect(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(joined),
    ).toBe(false);
  });
});
