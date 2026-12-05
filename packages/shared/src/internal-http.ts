import http from "node:http";
import https from "node:https";

export interface InternalHttpClientOptions {
  timeoutMs?: number;
  useFetch?: boolean;
  maxSockets?: number;
  maxResponseBytes?: number;
  defaultHeaders?: Record<string, string>;
}

export interface InternalHttpResponse {
  status: number;
  ok: boolean;
  bodyText: string;
  json<T = unknown>(): T;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_SOCKETS = 64;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/**
 * HTTP client dùng chung cho giao tiếp nội bộ giữa các container (Gateway -> API, API/Worker -> Meilisearch):
 * dùng `node:http`/`https` với `keepAlive: true` + `noDelay: true` (`TCP_NODELAY`) và `Content-Length` tường minh
 * để loại bỏ khựng TCP Delayed ACK (+40 ms) gặp ở `globalThis.fetch` (`undici`) trên Linux bridge Docker.
 */
export class InternalHttpClient {
  readonly baseUrl: string;
  private readonly parsedBaseUrl: URL;
  private readonly timeoutMs: number;
  private readonly useFetch: boolean;
  private readonly maxResponseBytes: number;
  private readonly defaultHeaders: Record<string, string>;
  private readonly httpAgent: http.Agent | null;
  private readonly httpsAgent: https.Agent | null;

  constructor(baseUrl: string, options: InternalHttpClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.parsedBaseUrl = new URL(this.baseUrl);
    if (this.parsedBaseUrl.protocol !== "http:" && this.parsedBaseUrl.protocol !== "https:") {
      throw new Error(`Unsupported internal HTTP protocol: ${this.parsedBaseUrl.protocol}`);
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.useFetch = Boolean(options.useFetch);
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.defaultHeaders = { ...(options.defaultHeaders ?? {}) };

    const maxSockets = options.maxSockets ?? DEFAULT_MAX_SOCKETS;
    if (!this.useFetch) {
      this.httpAgent =
        this.parsedBaseUrl.protocol === "http:"
          ? new http.Agent({ keepAlive: true, noDelay: true, maxSockets })
          : null;
      this.httpsAgent =
        this.parsedBaseUrl.protocol === "https:"
          ? new https.Agent({ keepAlive: true, noDelay: true, maxSockets })
          : null;
    } else {
      this.httpAgent = null;
      this.httpsAgent = null;
    }
  }

  close(): void {
    this.httpAgent?.destroy();
    this.httpsAgent?.destroy();
  }

  async get(path: string, headers: Record<string, string> = {}): Promise<InternalHttpResponse> {
    return this.request("GET", path, { headers });
  }

  async postJson(
    path: string,
    payload: unknown,
    headers: Record<string, string> = {},
  ): Promise<InternalHttpResponse> {
    return this.request("POST", path, {
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(payload),
    });
  }

  async request(
    method: string,
    path: string,
    opts: { headers?: Record<string, string>; body?: string } = {},
  ): Promise<InternalHttpResponse> {
    if (!path.startsWith("/")) {
      throw new Error(`InternalHttpClient path must start with '/': ${path}`);
    }
    const mergedHeaders: Record<string, string> = {
      ...this.defaultHeaders,
      ...(opts.headers ?? {}),
    };

    const raw = await this.rawRequest(method, path, mergedHeaders, opts.body);
    return {
      status: raw.status,
      ok: raw.status >= 200 && raw.status < 300,
      bodyText: raw.bodyText,
      json: <T = unknown>() => JSON.parse(raw.bodyText) as T,
    };
  }

  private async rawRequest(
    method: string,
    path: string,
    headers: Record<string, string>,
    bodyStr?: string,
  ): Promise<{ status: number; bodyText: string }> {
    if (this.useFetch) {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: bodyStr,
        redirect: "error",
        signal: globalThis.AbortSignal.timeout(this.timeoutMs),
      });
      const contentLen = Number(res.headers.get("content-length") ?? "0");
      if (Number.isFinite(contentLen) && contentLen > this.maxResponseBytes) {
        throw new Error(
          `Internal HTTP response exceeded maxResponseBytes (${this.maxResponseBytes})`,
        );
      }
      if (res.status === 204) {
        return { status: res.status, bodyText: "" };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.byteLength > this.maxResponseBytes) {
        throw new Error(
          `Internal HTTP response exceeded maxResponseBytes (${this.maxResponseBytes})`,
        );
      }
      return { status: res.status, bodyText: buf.toString("utf8") };
    }

    const payloadBuf = bodyStr !== undefined ? Buffer.from(bodyStr, "utf8") : null;
    const reqHeaders: Record<string, string> = { ...headers };
    if (payloadBuf !== null) {
      reqHeaders["Content-Length"] = String(payloadBuf.byteLength);
    }

    const basePath = this.parsedBaseUrl.pathname === "/" ? "" : this.parsedBaseUrl.pathname;
    const isHttps = this.parsedBaseUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    const agent = isHttps ? (this.httpsAgent ?? undefined) : (this.httpAgent ?? undefined);

    return new Promise<{ status: number; bodyText: string }>((resolve, reject) => {
      let settled = false;
      let req: http.ClientRequest | null = null;
      const deadline = setTimeout(() => {
        const err = new Error(`Internal HTTP request timed out after ${this.timeoutMs}ms`);
        if (req) {
          req.destroy(err);
        } else if (!settled) {
          settled = true;
          reject(err);
        }
      }, this.timeoutMs);

      const finish = (err: Error | null, value?: { status: number; bodyText: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        if (err) {
          reject(err);
        } else {
          resolve(value!);
        }
      };

      req = transport.request(
        {
          protocol: this.parsedBaseUrl.protocol,
          hostname: this.parsedBaseUrl.hostname,
          port: this.parsedBaseUrl.port ? Number(this.parsedBaseUrl.port) : isHttps ? 443 : 80,
          path: `${basePath}${path}`,
          method,
          agent,
          headers: reqHeaders,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on("data", (chunk: Buffer | string) => {
            const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            totalBytes += buf.byteLength;
            if (totalBytes > this.maxResponseBytes) {
              const sizeErr = new Error(
                `Internal HTTP response exceeded maxResponseBytes (${this.maxResponseBytes})`,
              );
              req?.destroy(sizeErr);
              finish(sizeErr);
              return;
            }
            chunks.push(buf);
          });
          res.on("end", () => {
            finish(null, {
              status: res.statusCode ?? 500,
              bodyText: chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "",
            });
          });
          res.on("close", () => {
            if (!settled && !res.complete) {
              finish(new Error("Internal HTTP response stream closed prematurely"));
            }
          });
          res.on("error", (err) => finish(err));
        },
      );
      req.setNoDelay(true);
      req.on("error", (err) => finish(err));
      if (payloadBuf !== null) {
        req.end(payloadBuf);
      } else {
        req.end();
      }
    });
  }
}
