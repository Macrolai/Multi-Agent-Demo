"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { SparkIcon } from "@/components/icons";

export function LoginForm() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setError(payload?.error?.message ?? "登录失败，请重试");
        return;
      }
      router.replace("/");
      router.refresh();
    } catch {
      setError("登录失败，请重试");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-surface-secondary px-4">
      <div className="w-full max-w-[360px] rounded-l border-[.5px] border-line-subtle bg-surface-elevated p-6 shadow-float">
        <div className="flex items-center gap-2">
          <span className="grid h-6 w-6 place-items-center rounded-s bg-gradient-to-br from-[#5b7bff] to-brand text-white shadow-brand">
            <SparkIcon size={14} />
          </span>
          <h1 className="text-h2 font-semibold tracking-[-0.01em] text-ink-primary">登录 Atoms</h1>
        </div>
        <p className="mt-2 text-small text-ink-secondary">
          登录后继续使用多 Agent 协作工作台。
        </p>

        <form className="mt-6 space-y-3" onSubmit={submit}>
          <label className="block">
            <span className="mb-1 block text-caption text-ink-secondary">用户名</span>
            <input
              name="username"
              autoComplete="username"
              autoFocus
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              className="h-9 w-full rounded-m border-[.5px] border-line bg-surface-base px-2.5 text-small text-ink-primary outline-none transition-shadow duration-140 focus:border-brand-tint30 focus-visible:shadow-focus"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-caption text-ink-secondary">密码</span>
            <input
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="h-9 w-full rounded-m border-[.5px] border-line bg-surface-base px-2.5 text-small text-ink-primary outline-none transition-shadow duration-140 focus:border-brand-tint30 focus-visible:shadow-focus"
            />
          </label>

          {error ? (
            <p role="alert" className="rounded-m bg-danger-tint px-2.5 py-2 text-caption text-danger">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={submitting}
            className="press mt-1 flex h-9 w-full items-center justify-center rounded-m bg-brand text-body-strong text-white shadow-brand transition-colors duration-140 hover:bg-brand-hover disabled:opacity-60"
          >
            {submitting ? "登录中…" : "登录"}
          </button>
        </form>
      </div>
    </main>
  );
}
