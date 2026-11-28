/**
 * Giao diện chuẩn hoá OIDC / SSO Adapter (FR-AUTH-02, ADR-0007).
 * GĐ2b chỉ định nghĩa interface (chưa cài đặt provider thật hoặc Mock OIDC — phần đó thuộc GĐ6).
 */
export interface OidcAuthorizationRequest {
  state: string;
  nonce: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  redirectUri: string;
}

export interface OidcCallbackInput {
  code: string;
  state: string;
  codeVerifier: string;
  expectedState: string;
  expectedNonce: string;
  redirectUri: string;
}

export interface OidcIdentityProfile {
  provider: "google" | "oidc";
  providerSubject: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
}

export interface OidcAuthAdapter {
  buildAuthorizationUrl(request: OidcAuthorizationRequest): Promise<string>;
  exchangeCodeAndVerify(input: OidcCallbackInput): Promise<OidcIdentityProfile>;
}

export const OIDC_AUTH_ADAPTER = Symbol("OIDC_AUTH_ADAPTER");
