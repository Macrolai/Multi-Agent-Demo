import type { RunStatus } from "@/lib/runs";

/**
 * 会话仍在执行时显示的小型加载指示。只反映最近的 Run 真实状态：
 * queued 表示已入队待执行，running 表示正在执行。
 */
export function RunActivityIndicator({
  status,
  className = "",
}: {
  status?: RunStatus | null;
  className?: string;
}) {
  if (status !== "queued" && status !== "running") return null;
  const label = status === "queued" ? "排队中" : "运行中";
  return (
    <span
      role="status"
      aria-label={label}
      title={label}
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center text-brand ${className}`}
    >
      <span
        aria-hidden
        className="h-2.5 w-2.5 animate-spin rounded-full border border-brand border-t-transparent"
      />
    </span>
  );
}
