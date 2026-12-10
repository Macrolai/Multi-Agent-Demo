import { describe, expect, it } from "vitest";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  createSessionToken,
  credentialsFromEnv,
  verifyCredentials,
  verifySessionToken,
} from "@/lib/auth";

const ENV: Record<string, string | undefined> = {
  ATOMS_LOGIN_USERNAME: "alice",
  ATOMS_LOGIN_PASSWORD: "correct-horse",
  ATOMS_SESSION_SECRET: "test-secret",
};

describe("login credentials", () => {
  it("accepts the configured username and password only", () => {
    expect(verifyCredentials("alice", "correct-horse", ENV)).toBe(true);
    expect(verifyCredentials("alice", "wrong", ENV)).toBe(false);
    expect(verifyCredentials("bob", "correct-horse", ENV)).toBe(false);
    expect(verifyCredentials("", "", ENV)).toBe(false);
  });

  it("falls back to the demo account when env is not configured", () => {
    expect(credentialsFromEnv({})).toEqual({ username: "atoms", password: "atoms" });
  });
});

describe("session token", () => {
  it("round-trips the signed username and exposes the cookie name", () => {
    const token = createSessionToken("alice", 1_000, ENV);
    expect(SESSION_COOKIE).toBe("atoms_session");
    expect(verifySessionToken(token, 1_000 + 1000, ENV)).toEqual({ username: "alice" });
  });

  it("rejects tampered payloads and signatures", () => {
    const token = createSessionToken("alice", 1_000, ENV);
    const [payload, signature] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ u: "admin", exp: Date.now() + SESSION_TTL_SECONDS * 1000 }),
      "utf8",
    ).toString("base64url");

    expect(verifySessionToken(`${forged}.${signature}`, 2_000, ENV)).toBeNull();
    expect(verifySessionToken(`${payload}.${"x".repeat(signature.length)}`, 2_000, ENV)).toBeNull();
    expect(verifySessionToken("not-a-token", 2_000, ENV)).toBeNull();
  });

  it("rejects expired and differently-signed tokens", () => {
    const token = createSessionToken("alice", 1_000, ENV);
    expect(verifySessionToken(token, 1_000 + SESSION_TTL_SECONDS * 1000 + 1, ENV)).toBeNull();
    expect(verifySessionToken(token, 2_000, { ...ENV, ATOMS_SESSION_SECRET: "other" })).toBeNull();
  });
});
