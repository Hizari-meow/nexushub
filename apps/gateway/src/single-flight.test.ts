import { describe, expect, it } from "vitest";
import { runSingleFlight } from "./single-flight.js";

describe("Gateway single-flight coalescing", () => {
  it("executes source loader exactly once for overlapping identical keys and delivers identical results", async () => {
    const inFlight = new Map<string, Promise<Array<{ seq: number; text: string }>>>();
    let loaderCalls = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const requests = Array.from({ length: 12 }, () =>
      runSingleFlight(inFlight, "ws1:ch1:1:5", async () => {
        loaderCalls += 1;
        await barrier;
        return [1, 2, 3, 4, 5].map((seq) => ({ seq, text: `msg-${seq}` }));
      }),
    );

    expect(loaderCalls).toBe(1);
    expect(inFlight.size).toBe(1);

    releaseBarrier();
    const results = await Promise.all(requests);
    expect(inFlight.size).toBe(0);
    for (const r of results) {
      expect(r.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    }

    // Sau khi đợt đầu xong, yêu cầu mới tạo một lượt fetch mới sạch sẽ
    const nextRes = await runSingleFlight(inFlight, "ws1:ch1:1:5", async () => {
      loaderCalls += 1;
      return [{ seq: 6, text: "msg-6" }];
    });
    expect(loaderCalls).toBe(2);
    expect(nextRes.map((m) => m.seq)).toEqual([6]);
  });

  it("clears in-flight slot on failure so subsequent calls can recover", async () => {
    const inFlight = new Map<string, Promise<string>>();
    let attempts = 0;

    await expect(
      Promise.all([
        runSingleFlight(inFlight, "doc:err", async () => {
          attempts += 1;
          throw new Error("transient upstream failure");
        }),
        runSingleFlight(inFlight, "doc:err", async () => {
          attempts += 1;
          return "unreachable";
        }),
      ]),
    ).rejects.toThrow("transient upstream failure");

    expect(attempts).toBe(1);
    expect(inFlight.size).toBe(0);

    const recovered = await runSingleFlight(inFlight, "doc:err", async () => {
      attempts += 1;
      return "recovered";
    });
    expect(attempts).toBe(2);
    expect(recovered).toBe("recovered");
  });
});
