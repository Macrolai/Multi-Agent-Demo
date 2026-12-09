import type { FolderStatus } from "@/lib/folder-status";

const STATUS_COLOR: Record<FolderStatus, string> = {
  ok: "bg-success",
  missing: "bg-danger",
  replaced: "bg-danger",
  outside_root: "bg-danger",
  unbound: "bg-danger",
  not_writable: "bg-warn",
};

interface StatusDotProps {
  status: FolderStatus;
  label?: string;
  /** The sidebar hides the green dot in normal state; the header always shows it. */
  hideWhenOk?: boolean;
  className?: string;
}

export function StatusDot({ status, label, hideWhenOk = false, className = "" }: StatusDotProps) {
  if (hideWhenOk && status === "ok") return null;
  return (
    <span
      role="img"
      aria-label={label ?? status}
      title={label ?? status}
      className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_COLOR[status]} ${className}`}
    />
  );
}
