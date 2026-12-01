/**
 * Thực thi bảo đảm single-flight theo `key`: mọi yêu cầu trùng lặp phát sinh
 * trong khi tác vụ gốc đang chạy sẽ chờ chung 1 Promise nguồn, sau đó tự dọn slot.
 */
export async function runSingleFlight<T>(
  inFlight: Map<string, Promise<T>>,
  key: string,
  loader: () => Promise<T>,
): Promise<T> {
  const existing = inFlight.get(key);
  if (existing) {
    return existing;
  }

  const promise = loader().finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}
