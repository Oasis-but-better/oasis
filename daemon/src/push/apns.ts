// APNs over HTTP/2 with a token-based (ES256 JWT) sign-in. Only node:http2 and node:crypto.
// The transport is injected so tests never reach the network. Nothing here logs or returns the key.

import { createPrivateKey, sign } from "node:crypto";
import { connect } from "node:http2";

export interface ApnsRequest {
  host: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface ApnsResponse {
  status: number;
  body: string;
}

export type ApnsTransport = (r: ApnsRequest) => Promise<ApnsResponse>;

export const APNS_HOST = "api.push.apple.com";
export const APNS_SANDBOX_HOST = "api.sandbox.push.apple.com";

/** One HTTP/2 request on a fresh connection, closed after the answer. Pushes are rare, so no pool. */
export function http2Transport(timeoutMs = 10_000): ApnsTransport {
  return (r) =>
    new Promise<ApnsResponse>((resolve, reject) => {
      const client = connect(`https://${r.host}`);
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.close();
        fn();
      };
      const timer = setTimeout(() => done(() => reject(new Error("APNs request timed out"))), timeoutMs);
      client.on("error", (e) => done(() => reject(e)));
      const req = client.request({ ":method": "POST", ":path": r.path, ...r.headers });
      let status = 0;
      let body = "";
      req.setEncoding("utf8");
      req.on("response", (h) => void (status = Number(h[":status"] ?? 0)));
      req.on("data", (c: string) => void (body += c));
      req.on("end", () => done(() => resolve({ status, body })));
      req.on("error", (e) => done(() => reject(e)));
      req.end(r.body);
    });
}

const b64url = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

/** A signed provider token: header {alg ES256, kid}, claims {iss team, iat}. */
export function signJwt(pem: string, keyId: string, teamId: string, nowSec: number): string {
  const data = `${b64url(JSON.stringify({ alg: "ES256", kid: keyId }))}.${b64url(JSON.stringify({ iss: teamId, iat: nowSec }))}`;
  const sig = sign("sha256", Buffer.from(data), { key: createPrivateKey(pem), dsaEncoding: "ieee-p1363" });
  return `${data}.${b64url(sig)}`;
}

/** APNs wants a new token at most every hour and at least every 20 minutes of use: reuse one for 50 minutes. */
export const JWT_TTL_MS = 50 * 60_000;

export class JwtCache {
  private cached?: { id: string; token: string; at: number };

  token(pem: string, keyId: string, teamId: string, nowMs: number): string {
    const id = `${keyId}:${teamId}`;
    const c = this.cached;
    if (c && c.id === id && nowMs - c.at < JWT_TTL_MS) return c.token;
    const token = signJwt(pem, keyId, teamId, Math.floor(nowMs / 1000));
    this.cached = { id, token, at: nowMs };
    return token;
  }

  reset(): void {
    this.cached = undefined;
  }
}
