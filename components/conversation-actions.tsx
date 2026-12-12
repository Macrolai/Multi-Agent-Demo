"use client";

import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { FloatingLayer } from "@/components/floating-layer";
import { DotsIcon } from "@/components/icons";
import { IconButton } from "@/components/icon-button";
import { showToast } from "@/components/toast";

/** 会话行统一的归档/删除入口，菜单挂在 body 上以免被滚动容器裁切。 */
export function ConversationActions({
  conversation,
  onChanged,
}: {
  conversation: { id: string; title: string };
  onChanged?: () => void;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  function closeMenu() {
    setMenuOpen(false);
    setMenuAnchor(null);
  }

  async function archive() {
    closeMenu();
    try {
      const response = await fetch(`/api/conversations/${conversation.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: true }),
      });
      if (!response.ok) {
        showToast("归档失败，请重试");
        return;
      }
      showToast("任务已归档");
      onChanged?.();
      router.refresh();
    } catch {
      showToast("归档失败");
    }
  }

  async function remove(): Promise<string | null> {
    try {
      const response = await fetch(`/api/conversations/${conversation.id}`, {
        method: "DELETE",
      });
      if (!response.ok) return "删除失败，请重试";
      setConfirmOpen(false);
      showToast("任务已删除");
      if (pathname === `/tasks/${conversation.id}`) router.push("/");
      onChanged?.();
      router.refresh();
      return null;
    } catch {
      return "删除失败，请重试";
    }
  }

  return (
    <>
      <IconButton
        label={`任务操作「${conversation.title}」`}
        size="sm"
        onClick={(event) => {
          setMenuOpen(true);
          setMenuAnchor(event.currentTarget);
        }}
      >
        <DotsIcon size={14} />
      </IconButton>

      <FloatingLayer
        open={menuOpen && menuAnchor !== null}
        anchor={menuAnchor}
        onClose={closeMenu}
        align="end"
        role="menu"
        ariaLabel={`任务操作「${conversation.title}」`}
        panelClassName="w-40 rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle animate-pop"
      >
        <div>
          <button
            type="button"
            role="menuitem"
            onClick={() => void archive()}
            className="flex h-8 w-full items-center rounded-m px-2.5 text-left text-small text-ink-primary transition-colors duration-120 hover:bg-hover"
          >
            归档任务
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              closeMenu();
              setConfirmOpen(true);
            }}
            className="flex h-8 w-full items-center rounded-m px-2.5 text-left text-small text-danger transition-colors duration-120 hover:bg-hover"
          >
            删除任务
          </button>
        </div>
      </FloatingLayer>

      <ConfirmDialog
        open={confirmOpen}
        title={`删除任务「${conversation.title}」？`}
        description="任务及其消息记录会被删除，项目文件夹中的产出文件不会被删除。"
        confirmLabel="删除任务"
        destructive
        onConfirm={remove}
        onClose={() => setConfirmOpen(false)}
      />
    </>
  );
}
