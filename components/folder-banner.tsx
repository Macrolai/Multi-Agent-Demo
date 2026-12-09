import type { FolderStatus } from "@/lib/folder-status";
import { folderStatusLabel } from "@/lib/folder-status";

export function FolderBanner({ status }: { status: FolderStatus }) {
  return (
    <div
      role="status"
      className="flex h-10 shrink-0 items-center justify-between gap-4 border-b-[.5px] border-line-subtle bg-danger-tint px-6 text-small text-ink-primary"
    >
      <span>
        项目文件夹不可用：{folderStatusLabel(status)}。历史仍可查看，新的任务与发送已暂时禁用。
      </span>
      <button
        type="button"
        disabled
        title="重新绑定将在 D2 接入"
        className="shrink-0 rounded-m px-2 py-1 text-body-strong text-danger disabled:opacity-60"
      >
        重新绑定
      </button>
    </div>
  );
}
