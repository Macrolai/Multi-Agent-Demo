"use client";

import { useCallback, useState } from "react";

export type FolderState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "ok"; path: string }
  | { kind: "error"; code: string; message: string }
  | { kind: "conflict"; code: string; message: string };

const CONFLICT_CODES = new Set(["already_bound", "marker_conflict"]);

export interface FolderValidation {
  state: FolderState;
  reset: () => void;
  check: (path: string) => Promise<void>;
}

/** Shared folder validation state machine for create and rebind dialogs. */
export function useFolderValidation(): FolderValidation {
  const [state, setState] = useState<FolderState>({ kind: "idle" });

  const check = useCallback(async (rawPath: string) => {
    const path = rawPath.trim();
    if (!path) {
      setState({ kind: "error", code: "folder_required", message: "请选择项目文件夹" });
      return;
    }
    setState({ kind: "checking" });
    try {
      const response = await fetch("/api/runtime/folders/validate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path }),
      });
      const payload = await response.json();
      const data = payload?.data;
      if (data?.ok) {
        setState({ kind: "ok", path: data.path });
        return;
      }
      const first = data?.errors?.[0] ?? { code: "path_not_found", message: "路径不可用" };
      setState({
        kind: CONFLICT_CODES.has(first.code) ? "conflict" : "error",
        code: first.code,
        message: first.message,
      });
    } catch {
      setState({ kind: "error", code: "network_error", message: "校验失败，请重试" });
    }
  }, []);

  const reset = useCallback(() => setState({ kind: "idle" }), []);

  return { state, reset, check };
}
