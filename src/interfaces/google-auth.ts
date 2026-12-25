import { createSign } from "crypto";
import { readFile, stat } from "fs/promises";

/**
 * Minimal Google service-account auth: read a JSON key file, sign an RS256
 * JWT, exchange it for an OAuth access token, cache it until shortly before
 * it expires. No dependency beyond node:crypto.
 *
 * The key never leaves this module except as a signature. Errors never
 * include file contents, the private key, or the signed assertion.
 */

/** Always exchange at Google's endpoint, never at a `token_uri` from the file. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  private_key_id?: string;
}

export interface LoadedKey {
  key: ServiceAccountKey;
  /** Set when the file is readable by group or others. */
  permissionWarning?: string;
}

export interface TokenSource {
  getToken(): Promise<string>;
}

/** OAuth client + refresh token for a real Workspace user (`gcloud`/`gws` "authorized_user" file). */
export interface AuthorizedUser {
  client_id: string;
  client_secret: string;
  refresh_token: string;
}

export type GoogleCredentials =
  | { kind: "service_account"; key: ServiceAccountKey; permissionWarning?: string }
  | { kind: "authorized_user"; user: AuthorizedUser; permissionWarning?: string };

async function readCredentialsFile(path: string): Promise<{ parsed: any; permissionWarning?: string }> {
  if (!path) throw new Error("no credentials file configured (set GOOGLE_CHAT_CREDENTIALS or GOOGLE_APPLICATION_CREDENTIALS)");
  let raw: string;
  let mode = 0;
  try {
    mode = (await stat(path)).mode;
    raw = await readFile(path, "utf-8");
  } catch (err: any) {
    throw new Error(`cannot read credentials file (${err?.code || "error"})`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Deliberately not including the parser message: it can quote file contents.
    throw new Error("credentials file is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("credentials file is not a JSON object");
  const permissionWarning = process.platform !== "win32" && (mode & 0o077) !== 0
    ? `credentials file is readable by group or others (mode ${(mode & 0o777).toString(8)}); chmod 600 recommended`
    : undefined;
  return { parsed, permissionWarning };
}

/**
 * Parse a credentials file of either kind: a service-account key (the agent
 * acts as a Chat app) or an `authorized_user` refresh token (the agent acts as
 * a real Workspace user). Throws generic errors only.
 */
export async function loadGoogleCredentials(path: string): Promise<GoogleCredentials> {
  const { parsed, permissionWarning } = await readCredentialsFile(path);
  if (parsed.type === "authorized_user") {
    for (const field of ["client_id", "client_secret", "refresh_token"]) {
      if (typeof parsed[field] !== "string" || !parsed[field]) {
        throw new Error(`credentials file is missing ${field}`);
      }
    }
    return {
      kind: "authorized_user",
      user: { client_id: parsed.client_id, client_secret: parsed.client_secret, refresh_token: parsed.refresh_token },
      permissionWarning,
    };
  }
  const { key } = parseServiceAccount(parsed);
  return { kind: "service_account", key, permissionWarning };
}

/** Parse a service-account key file. Throws generic errors only. */
export async function loadServiceAccountKey(path: string): Promise<LoadedKey> {
  const { parsed, permissionWarning } = await readCredentialsFile(path);
  const { key } = parseServiceAccount(parsed);
  return permissionWarning ? { key, permissionWarning } : { key };
}

function parseServiceAccount(parsed: any): { key: ServiceAccountKey } {
  if (parsed.type !== "service_account") {
    throw new Error("credentials file is not a service account key or authorized_user file");
  }
  if (typeof parsed.client_email !== "string" || !parsed.client_email || typeof parsed.private_key !== "string" || !parsed.private_key) {
    throw new Error("credentials file is missing client_email or private_key");
  }
  return {
    key: {
      client_email: parsed.client_email,
      private_key: parsed.private_key,
      private_key_id: typeof parsed.private_key_id === "string" ? parsed.private_key_id : undefined,
    },
  };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/** Build and sign the JWT bearer assertion. Exported for tests. */
export function signAssertion(key: ServiceAccountKey, scopes: string[], nowSec: number): string {
  const header: Record<string, string> = { alg: "RS256", typ: "JWT" };
  if (key.private_key_id) header.kid = key.private_key_id;
  const claims = {
    iss: key.client_email,
    scope: scopes.join(" "),
    aud: GOOGLE_TOKEN_URL,
    iat: nowSec,
    exp: nowSec + 3600,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(unsigned);
  const signature = signer.sign(key.private_key);
  return `${unsigned}.${base64url(signature)}`;
}

export class ServiceAccountTokenSource implements TokenSource {
  private token: string | null = null;
  private expiresAt = 0;
  private inflight: Promise<string> | null = null;

  constructor(
    private key: ServiceAccountKey,
    private scopes: string[],
    private fetchImpl: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {}

  async getToken(): Promise<string> {
    // Refresh a minute early so a token never expires mid-request.
    if (this.token && this.now() < this.expiresAt - 60_000) return this.token;
    if (!this.inflight) {
      this.inflight = this.mint().finally(() => { this.inflight = null; });
    }
    return this.inflight;
  }

  private async mint(): Promise<string> {
    let assertion: string;
    try {
      assertion = signAssertion(this.key, this.scopes, Math.floor(this.now() / 1000));
    } catch {
      throw new Error("could not sign token request (is private_key a valid PEM key?)");
    }
    const res = await this.fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(30_000),
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    let body: any = null;
    try { body = await res.json(); } catch {}
    if (!res.ok || !body?.access_token) {
      // Google's error code (e.g. invalid_grant) is safe to log; nothing else is echoed.
      const code = typeof body?.error === "string" ? body.error : "unknown_error";
      const error: any = new Error(`token exchange failed: ${res.status} ${code}`);
      error.status = res.status;
      throw error;
    }
    this.token = body.access_token as string;
    const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
    this.expiresAt = this.now() + ttl * 1000;
    return this.token;
  }
}

/**
 * Access tokens for a real Workspace user, minted from a refresh token. The
 * scopes are the ones the user granted at sign-in; a refresh can't add more.
 */
export class RefreshTokenSource implements TokenSource {
  private token: string | null = null;
  private expiresAt = 0;
  private inflight: Promise<string> | null = null;

  constructor(
    private user: AuthorizedUser,
    private fetchImpl: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {}

  async getToken(): Promise<string> {
    if (this.token && this.now() < this.expiresAt - 60_000) return this.token;
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => { this.inflight = null; });
    }
    return this.inflight;
  }

  private async refresh(): Promise<string> {
    const res = await this.fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(30_000),
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: this.user.client_id,
        client_secret: this.user.client_secret,
        refresh_token: this.user.refresh_token,
      }).toString(),
    });
    let body: any = null;
    try { body = await res.json(); } catch {}
    if (!res.ok || !body?.access_token) {
      // invalid_grant here usually means the refresh token was revoked or expired.
      const code = typeof body?.error === "string" ? body.error : "unknown_error";
      const error: any = new Error(`token refresh failed: ${res.status} ${code}`);
      error.status = res.status;
      throw error;
    }
    this.token = body.access_token as string;
    const ttl = Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600;
    this.expiresAt = this.now() + ttl * 1000;
    return this.token;
  }
}
