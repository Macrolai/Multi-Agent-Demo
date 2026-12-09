"use client";

import { useState } from "react";
import { showToast } from "@/components/toast";

interface FolderPickerButtonProps {
  onPicked: (path: string) => void;
  disabled?: boolean;
}

/** Calls the runtime folder dialog; falls back to manual input with a toast. */
export function FolderPickerButton({ onPicked, disabled = false }: FolderPickerButtonProps) {
  const [busy, setBusy] = useState(false);

  async function pick() {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch("/api/runtime/folder-picker");
      if (response.status === 204) return;
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        showToast(payload?.error?.message ?? "系统目录选择器不可用，请手动输入绝对路径");
        return;
      }
      const picked = payload?.data?.path;
      if (typeof picked === "string" && picked) onPicked(picked);
    } catch {
      showToast("系统目录选择器不可用，请手动输入绝对路径");
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      onClick={() => void pick()}
      disabled={disabled || busy}
      className="h-10 shrink-0 rounded-m bg-surface-elevated px-3 text-body-strong text-ink-primary shadow-rim transition-colors duration-120 hover:bg-hover disabled:opacity-50"
    >
      {busy ? "打开中…" : "选择"}
    </button>
  );
}
