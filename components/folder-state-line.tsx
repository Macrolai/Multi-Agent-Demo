import type { FolderState } from "@/lib/use-folder-validation";

export function FolderStateLine({ state }: { state: FolderState }) {
  if (state.kind === "idle") {
    return <p className="mt-1.5 text-caption text-ink-tertiary">尚未选择文件夹</p>;
  }
  if (state.kind === "checking") {
    return <p className="mt-1.5 text-caption text-ink-secondary">正在校验…</p>;
  }
  if (state.kind === "ok") {
    return (
      <p className="mt-1.5 flex min-w-0 items-center gap-1 text-caption text-success">
        <span className="shrink-0" aria-hidden>✓ 目录可写</span>
        <span className="truncate font-mono text-ink-secondary" title={state.path}>
          {state.path}
        </span>
      </p>
    );
  }
  return (
    <p role="alert" className="mt-1.5 flex items-center gap-1 text-caption text-danger">
      <span aria-hidden>!</span> {state.message}
      {state.kind === "conflict" ? "，请换一个文件夹" : ""}
    </p>
  );
}
