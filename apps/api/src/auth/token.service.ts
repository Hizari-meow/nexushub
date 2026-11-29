import crypto from "node:crypto";
import { Injectable } from "@nestjs/common";
import { SignJWT, jwtVerify } from "jose";
import { ACCESS_TOKEN_TTL_SECONDS, type WorkspaceRole } from "@nexushub/shared";

export interface AccessTokenClaims {
  sub: string;
  sid: string;
  scope: "preauth" | "workspace";
  workspaceId?: string;
  role?: WorkspaceRole;
  exp: number;
  jti: string;
}

function resolveJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 32) {
    return new TextEncoder().encode(secret);
  }
  const nodeEnv = process.env.NODE_ENV ?? "development";
  if (nodeEnv === "development" || nodeEnv === "test") {
    return new TextEncoder().encode("nexushub_dev_jwt_secret_minimum_32_bytes_key");
  }
  throw new Error("JWT_SECRET (minimum 32 chars) is required outside development/test");
}

@Injectable()
export class TokenService {
  private readonly secretKey = resolveJwtSecret();

  /**
   * Cấp Access Token JWT ngắn hạn (15 phút) với claim tối thiểu (không nhét PII/email).
   */
  async signAccessToken(input: {
    userId: string;
    sessionId: string;
    scope: "preauth" | "workspace";
    workspaceId?: string;
    role?: WorkspaceRole;
  }): Promise<{ token: string; expiresInSeconds: number }> {
    const payload: Record<string, string> = {
      scope: input.scope,
      sid: input.sessionId,
    };
    if (input.scope === "workspace") {
      if (!input.workspaceId || !input.role) {
        throw new Error("Workspace access token requires workspaceId and role");
      }
      payload.workspaceId = input.workspaceId;
      payload.role = input.role;
    }

    const token = await new SignJWT(payload)
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .setSubject(input.userId)
      .setIssuer("nexushub-api")
      .setAudience("nexushub-api")
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
      .sign(this.secretKey);

    return { token, expiresInSeconds: ACCESS_TOKEN_TTL_SECONDS };
  }

  async verifyAccessToken(token: string): Promise<AccessTokenClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.secretKey, {
        issuer: "nexushub-api",
        audience: "nexushub-api",
        algorithms: ["HS256"],
      });
      if (!payload.sub || typeof payload.sid !== "string" || typeof payload.exp !== "number") {
        return null;
      }
      const scope = payload.scope;
      if (scope !== "preauth" && scope !== "workspace") {
        return null;
      }
      if (
        scope === "workspace" &&
        (typeof payload.workspaceId !== "string" || typeof payload.role !== "string")
      ) {
        return null;
      }
      return {
        sub: payload.sub,
        sid: payload.sid,
        scope,
        workspaceId: typeof payload.workspaceId === "string" ? payload.workspaceId : undefined,
        role: typeof payload.role === "string" ? (payload.role as WorkspaceRole) : undefined,
        exp: payload.exp,
        jti: typeof payload.jti === "string" ? payload.jti : "",
      };
    } catch {
      return null;
    }
  }

  generateOpaqueToken(byteLength = 32): string {
    return crypto.randomBytes(byteLength).toString("base64url");
  }
}
