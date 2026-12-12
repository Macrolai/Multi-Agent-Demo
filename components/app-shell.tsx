"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Sidebar, type SidebarChat, type SidebarProject } from "@/components/sidebar";

interface MobileNavContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
}

const MobileNavContext = createContext<MobileNavContextValue>({
  open: false,
  setOpen: () => {},
});

export function useMobileNav(): MobileNavContextValue {
  return useContext(MobileNavContext);
}

export function MobileMenuButton() {
  const { open, setOpen } = useMobileNav();
  return (
    <button
      type="button"
      aria-label={open ? "关闭导航" : "打开导航"}
      aria-expanded={open}
      onClick={() => setOpen(!open)}
      className="press inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-m text-ink-secondary hover:bg-hover hover:text-ink-primary md:hidden"
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden>
        <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
      </svg>
    </button>
  );
}

export function AppShell({
  projects,
  chats,
  archivedProjects,
  archivedChats,
  children,
}: {
  projects: SidebarProject[];
  chats?: SidebarChat[];
  archivedProjects?: SidebarProject[];
  archivedChats?: SidebarChat[];
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!open) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // 登录页不渲染工作台侧栏。
  if (pathname === "/login") return <>{children}</>;

  return (
    <MobileNavContext.Provider value={{ open, setOpen }}>
      <div className="flex h-dvh overflow-hidden bg-surface-base">
        <Sidebar
          projects={projects}
          chats={chats}
          archivedProjects={archivedProjects}
          archivedChats={archivedChats}
          mobileOpen={open}
          onMobileClose={() => setOpen(false)}
        />
        <main className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</main>
      </div>
      {open ? (
        <button
          type="button"
          aria-label="关闭导航遮罩"
          onClick={() => setOpen(false)}
          className="fixed inset-0 z-30 animate-fade bg-[rgba(12,12,12,.32)] backdrop-blur-[1px] md:hidden"
        />
      ) : null}
    </MobileNavContext.Provider>
  );
}
