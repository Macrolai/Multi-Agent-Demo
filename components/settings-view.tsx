"use client";

import { useEffect, useState, type FormEvent } from "react";

interface LlmSettingsPayload {
  source: "database" | "env" | "none";
  baseUrl: string | null;
  model: string | null;
  maxTokens: number;
  hasApiKey: boolean;
  apiKeyMasked: string | null;
  envConfigured: boolean;
}

interface TestResult {
  ok: boolean;
  latencyMs: number;
  model: string;
  error?: string;
}

const SOURCE_LABEL: Record<LlmSettingsPayload["source"], string> = {
  database: "页面配置（优先）",
  env: "环境变量配置",
  none: "未配置（离线回退）",
};

export function SettingsView() {
  const [data, setData] = useState<LlmSettingsPayload | null>(null);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [maxTokens, setMaxTokens] = useState("8000");
  const [apiKey, setApiKey] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);

  useEffect(() => {
    void load();
  }, []);

  function apply(payload: LlmSettingsPayload) {
    setData(payload);
    setBaseUrl(payload.baseUrl ?? "");
    setModel(payload.model ?? "");
    setMaxTokens(String(payload.maxTokens || 8000));
    setApiKey("");
    setTestResult(null);
  }

  async function load() {
    setLoading(true);
    setNotice(null);
    try {
      const response = await fetch("/api/settings/llm");
      const payload = await response.json();
      if (!response.ok) {
        setNotice({ kind: "error", text: payload?.error?.message ?? "读取配置失败" });
        return;
      }
      apply(payload.data as LlmSettingsPayload);
    } catch {
      setNotice({ kind: "error", text: "读取配置失败，请刷新重试" });
    } finally {
      setLoading(false);
    }
  }

  function draftBody() {
    const parsedMax = Number(maxTokens);
    return {
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      maxTokens: Number.isFinite(parsedMax) ? parsedMax : undefined,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    };
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const response = await fetch("/api/settings/llm", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draftBody()),
      });
      const payload = await response.json();
      if (!response.ok) {
        setNotice({ kind: "error", text: payload?.error?.message ?? "保存失败" });
        return;
      }
      apply(payload.data as LlmSettingsPayload);
      setNotice({ kind: "ok", text: "配置已保存，后续 Run 会立即使用新配置" });
    } catch {
      setNotice({ kind: "error", text: "保存失败，请重试" });
    } finally {
      setSaving(false);
    }
  }

  async function test() {
    if (testing) return;
    setTesting(true);
    setNotice(null);
    setTestResult(null);
    try {
      const response = await fetch("/api/settings/llm/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draftBody()),
      });
      const payload = await response.json();
      if (!response.ok) {
        setNotice({ kind: "error", text: payload?.error?.message ?? "测试失败" });
        return;
      }
      setTestResult(payload.data as TestResult);
    } catch {
      setNotice({ kind: "error", text: "测试请求失败，请检查服务是否可访问" });
    } finally {
      setTesting(false);
    }
  }

  async function clearPageSettings() {
    if (clearing) return;
    if (!window.confirm("清除页面配置并回退到环境变量配置？")) return;
    setClearing(true);
    setNotice(null);
    try {
      const response = await fetch("/api/settings/llm", { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) {
        setNotice({ kind: "error", text: payload?.error?.message ?? "清除失败" });
        return;
      }
      apply(payload.data as LlmSettingsPayload);
      setNotice({ kind: "ok", text: "页面配置已清除，已回退环境变量配置" });
    } catch {
      setNotice({ kind: "error", text: "清除失败，请重试" });
    } finally {
      setClearing(false);
    }
  }

  return (
    <div className="mx-auto w-full max-w-[760px] px-4 py-6 md:px-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-h2 text-ink-primary">LLM 设置</h2>
          <p className="mt-1 text-small text-ink-secondary">
            配置 OpenAI-compatible Chat Completions 网关。页面配置优先于环境变量，未配置时回退离线输出。
          </p>
        </div>
        {data ? (
          <span
            className={`rounded-full px-2.5 py-1 text-caption ${
              data.source === "database"
                ? "bg-brand-tint8 text-brand-text"
                : data.source === "env"
                  ? "bg-surface-tertiary text-ink-secondary"
                  : "bg-surface-secondary text-ink-tertiary"
            }`}
          >
            {SOURCE_LABEL[data.source]}
          </span>
        ) : null}
      </div>

      <form className="surface-card mt-5 space-y-4 rounded-l border-[.5px] border-line-subtle p-4 shadow-card md:p-5" onSubmit={save}>
        <label className="block">
          <span className="mb-1 block text-caption font-medium text-ink-secondary">Base URL</span>
          <input
            name="baseUrl"
            required
            value={baseUrl}
            disabled={loading || saving}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="https://api.example.com/v1"
            className="h-9 w-full rounded-m border-[.5px] border-line bg-surface-base px-2.5 font-mono text-small text-ink-primary outline-none transition-shadow duration-140 focus:border-brand-tint30 focus-visible:shadow-focus disabled:opacity-60"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-caption font-medium text-ink-secondary">API Key</span>
          <input
            name="apiKey"
            type="password"
            autoComplete="off"
            value={apiKey}
            disabled={loading || saving}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={
              data?.source === "database" && data.hasApiKey
                ? "已保存密钥，留空保持不变"
                : data?.source === "env" && data.hasApiKey
                  ? "环境变量已配置；保存页面配置时请重新填写"
                  : "可选，本地服务可留空"
            }
            className="h-9 w-full rounded-m border-[.5px] border-line bg-surface-base px-2.5 font-mono text-small text-ink-primary outline-none transition-shadow duration-140 focus:border-brand-tint30 focus-visible:shadow-focus disabled:opacity-60"
          />
          {data?.source === "database" && data.hasApiKey ? (
            <span className="mt-1 block text-caption text-ink-tertiary">
              已保存：{data.apiKeyMasked}
            </span>
          ) : null}
        </label>

        <div className="grid gap-4 md:grid-cols-[1fr_180px]">
          <label className="block">
            <span className="mb-1 block text-caption font-medium text-ink-secondary">模型</span>
            <input
              name="model"
              required
              value={model}
              disabled={loading || saving}
              onChange={(event) => setModel(event.target.value)}
              placeholder="deepseek-chat"
              className="h-9 w-full rounded-m border-[.5px] border-line bg-surface-base px-2.5 font-mono text-small text-ink-primary outline-none transition-shadow duration-140 focus:border-brand-tint30 focus-visible:shadow-focus disabled:opacity-60"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-caption font-medium text-ink-secondary">Max Tokens</span>
            <input
              name="maxTokens"
              type="number"
              min={512}
              max={32000}
              step={1}
              value={maxTokens}
              disabled={loading || saving}
              onChange={(event) => setMaxTokens(event.target.value)}
              className="h-9 w-full rounded-m border-[.5px] border-line bg-surface-base px-2.5 font-mono text-small text-ink-primary outline-none transition-shadow duration-140 focus:border-brand-tint30 focus-visible:shadow-focus disabled:opacity-60"
            />
          </label>
        </div>

        {data?.source === "env" ? (
          <p className="rounded-m bg-surface-secondary px-2.5 py-2 text-caption text-ink-secondary">
            当前使用环境变量配置。保存页面配置后将优先于 ATOMS_LLM_*；环境变量中的密钥不会复制到页面配置，如需鉴权请重新填写。
          </p>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            type="submit"
            disabled={loading || saving}
            className="press h-8 rounded-m bg-brand px-3 text-body-strong text-white shadow-brand hover:bg-brand-hover disabled:opacity-60"
          >
            {saving ? "保存中…" : "保存配置"}
          </button>
          <button
            type="button"
            onClick={() => void test()}
            disabled={loading || testing}
            className="press h-8 rounded-m px-3 text-small text-ink-secondary shadow-rim hover:bg-hover hover:text-ink-primary disabled:opacity-60"
          >
            {testing ? "测试中…" : "测试连通性"}
          </button>
          {data?.source === "database" ? (
            <button
              type="button"
              onClick={() => void clearPageSettings()}
              disabled={clearing}
              className="press h-8 rounded-m px-3 text-small text-danger hover:bg-danger-tint disabled:opacity-60"
            >
              {clearing ? "清除中…" : "清除页面配置"}
            </button>
          ) : null}
        </div>

        {notice ? (
          <p
            role="status"
            className={`rounded-m px-2.5 py-2 text-caption ${
              notice.kind === "ok" ? "bg-surface-secondary text-success" : "bg-danger-tint text-danger"
            }`}
          >
            {notice.text}
          </p>
        ) : null}

        {testResult ? (
          <p
            role="status"
            className={`rounded-m px-2.5 py-2 text-caption ${
              testResult.ok ? "bg-surface-secondary text-success" : "bg-danger-tint text-danger"
            }`}
          >
            {testResult.ok
              ? `连接成功 · ${testResult.latencyMs}ms · ${testResult.model}`
              : `连接失败：${testResult.error ?? "未知错误"}`}
          </p>
        ) : null}
      </form>
    </div>
  );
}
