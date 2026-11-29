/**
 * Chặn tuyệt đối proxy Web chuyển tiếp bất kỳ đường dẫn nào tới `/internal/*`
 * hoặc mang theo bí mật nội bộ ngay cả khi cấu hình rewrite thay đổi trong tương lai.
 */
export function isDisallowedProxyPath(segments: string[]): boolean {
  return segments.some((seg) => seg.toLowerCase() === "internal");
}
