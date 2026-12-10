import { NextResponse } from "next/server";
import {
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  createSessionToken,
  verifyCredentials,
} from "@/lib/auth";
import { fail, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");

  const username = typeof body.username === "string" ? body.username.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!username || !password) {
    return fail("missing_credentials", "请输入用户名和密码", 400);
  }
  if (!verifyCredentials(username, password)) {
    return fail("invalid_credentials", "用户名或密码不正确", 401);
  }

  const response = NextResponse.json({ data: { username } });
  response.cookies.set({
    name: SESSION_COOKIE,
    value: createSessionToken(username),
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
  return response;
}
