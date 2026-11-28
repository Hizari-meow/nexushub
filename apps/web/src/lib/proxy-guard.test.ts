import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { GET, POST } from "../app/api/v1/[...path]/route.js";

describe("Web API proxy /internal/* isolation", () => {
  it("blocks /api/v1/internal/* paths with 404 before any upstream fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const req = new NextRequest("http://127.0.0.1:3005/api/v1/internal/v1/chat/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-secret": "nexushub_dev_internal_api_secret_key",
      },
      body: JSON.stringify({ content: "hijack" }),
    });

    const res = await POST(req, {
      params: Promise.resolve({ path: ["internal", "v1", "chat", "messages"] }),
    });
    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();

    const getReq = new NextRequest("http://127.0.0.1:3005/api/v1/internal/v1/chat/seq-snapshot");
    const getRes = await GET(getReq, {
      params: Promise.resolve({ path: ["internal", "v1", "chat", "seq-snapshot"] }),
    });
    expect(getRes.status).toBe(404);
    fetchSpy.mockRestore();
  });
});
