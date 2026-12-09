/** Pure folder-status helpers, safe to import from client components. */
export type FolderStatus =
  | "ok"
  | "missing"
  | "not_writable"
  | "replaced"
  | "outside_root"
  | "unbound";

export function folderStatusLabel(status: FolderStatus): string {
  switch (status) {
    case "ok":
      return "可写";
    case "missing":
      return "文件夹不可用";
    case "not_writable":
      return "没有写入权限";
    case "replaced":
      return "文件夹已被替换";
    case "outside_root":
      return "路径越出允许范围";
    case "unbound":
      return "尚未绑定文件夹";
  }
}
