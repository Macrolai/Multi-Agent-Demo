import { createHmac, timingSafeEqual } from "node:crypto";

type EnvLike = Record<string, string | undefined>;

export const SESSION_COOKIE = "atoms_session";
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Demo 默认账号；部署时用环境变量覆盖，不要把真实口令写进代码。 */
const DEFAULT_USERNAME = "atoms";
const DEFAULT_PASSWORD = "atoms";
/** 演示默认密钥；部署时必须通过 ATOMS_SESSION_SECRET 覆盖。 */
const DEFAULT_SECRET = "atoms-demo-session-secret";

export interface LoginCredentials {
  username: string;
  password: string;
}

export function credentialsFromEnv(env: EnvLike = process.env): LoginCredentials {
  return {
    username: env.ATOMS_LOGIN_USERNAME?.trim() || DEFAULT_USERNAME,
    password: env.ATOMS_LOGIN_PASSWORD ?? DEFAULT_PASSWORD,
  };
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifyCredentials(
  username: string,
  password: string,
  env: EnvLike = process.env,
): boolean {
  const expected = credentialsFromEnv(env);
  const userOk = safeEqual(username, expected.username);
  const passwordOk = safeEqual(password, expected.password);
  return userOk && passwordOk;
}

function sessionSecret(env: EnvLike = process.env): string {
  return env.ATOMS_SESSION_SECRET?.trim() || DEFAULT_SECRET;
}

function sign(payload: string, env: EnvLike): string {
  return createHmac("sha256", sessionSecret(env)).update(payload).digest("base64url");
}

export function createSessionToken(
  username: string,
  now = Date.now(),
  env: EnvLike = process.env,
): string {
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: now + SESSION_TTL_SECONDS * 1000 }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${sign(payload, env)}`;
}

export function verifySessionToken(
  token: string,
  now = Date.now(),
  env: EnvLike = process.env,
): { username: string } | null {
  const separator = token.lastIndexOf(".");
  if (separator <= 0) return null;
  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!safeEqual(signature, sign(payload, env))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      u?: unknown;
      exp?: unknown;
    };
    if (typeof data.u !== "string" || typeof data.exp !== "number") return null;
    if (data.exp <= now) return null;
    return { username: data.u };
  } catch {
    return null;
  }
}
