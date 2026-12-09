"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  CalendarIcon,
  ChevronRightIcon,
  DotsIcon,
  FolderIcon,
  HomeIcon,
  PanelIcon,
  PlusIcon,
  SparkIcon,
} from "@/components/icons";
import { IconButton } from "@/components/icon-button";
import { NewProjectDialog } from "@/components/new-project-dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ProjectEditDialog } from "@/components/project-edit-dialog";
import { ProjectRebindDialog } from "@/components/project-rebind-dialog";
import { StatusDot } from "@/components/status-dot";
import { TaskDrawer } from "@/components/task-drawer";
import { showToast } from "@/components/toast";
import { folderStatusLabel } from "@/lib/folder-status";
import type { ProjectSummary } from "@/lib/projects";

export interface SidebarTask {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
}

export interface SidebarProject extends ProjectSummary {
  tasks: SidebarTask[];
}

export function Sidebar({
  projects,
  mobileOpen = false,
  onMobileClose = () => {},
}: {
  projects: SidebarProject[];
  mobileOpen?: boolean;
  onMobileClose?: () => void;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [creatingTaskFor, setCreatingTaskFor] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<SidebarProject | null>(null);
  const [rebindTarget, setRebindTarget] = useState<SidebarProject | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<SidebarProject | null>(null);
  const [drawerTarget, setDrawerTarget] = useState<SidebarProject | null>(null);
  const [taskProjectId, setTaskProjectId] = useState<string | null>(null);

  useEffect(() => {
    const match = pathname.match(/^\/projects\/([^/]+)/);
    if (match) {
      setExpanded((previous) => {
        if (previous.has(match[1])) return previous;
        const next = new Set(previous);
        next.add(match[1]);
        return next;
      });
    }
  }, [pathname]);

  useEffect(() => {
    if (mobileOpen && collapsed) setCollapsed(false);
  }, [mobileOpen, collapsed]);

  useEffect(() => {
    const match = pathname.match(/^\/tasks\/([^/]+)/);
    if (!match) {
      setTaskProjectId(null);
      return;
    }
    let cancelled = false;
    fetch(`/api/conversations/${match[1]}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((payload) => {
        if (cancelled || !payload?.data?.projectId) return;
        const projectId = payload.data.projectId as string;
        setTaskProjectId(projectId);
        setExpanded((previous) => {
          if (previous.has(projectId)) return previous;
          const next = new Set(previous);
          next.add(projectId);
          return next;
        });
      })
      .catch(() => {
        // sidebar highlight is best-effort
      });
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  useEffect(() => {
    if (!menuFor) return;
    const timer = window.setTimeout(() => {
      document
        .querySelector<HTMLElement>('[data-project-menu="open"] [role="menuitem"]')
        ?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [menuFor]);

  useEffect(() => {
    if (!menuFor) return;
    function onPointerDown(event: MouseEvent) {
      const target = event.target as HTMLElement | null;
      if (!target?.closest("[data-project-menu]")) setMenuFor(null);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuFor(null);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuFor]);

  function toggleProject(projectId: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  async function createTask(project: SidebarProject) {
    if (project.folderStatus !== "ok" || creatingTaskFor) return;
    setCreatingTaskFor(project.id);
    try {
      const reusable = project.tasks.find((task) => task.messageCount === 0);
      let conversationId = reusable?.id;
      if (!conversationId) {
        const response = await fetch("/api/conversations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project_id: project.id }),
        });
        const payload = await response.json();
        if (!response.ok) return;
        conversationId = payload.data.id as string;
      }
      router.push(`/tasks/${conversationId}`);
      router.refresh();
    } finally {
      setCreatingTaskFor(null);
    }
  }

  function handleMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(index + 1) % items.length].focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(index - 1 + items.length) % items.length].focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0].focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1].focus();
    }
  }

  async function openInFileManager(project: SidebarProject) {
    setMenuFor(null);
    try {
      const response = await fetch("/api/runtime/folders/open", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: project.folderPath }),
      });
      if (!response.ok) showToast("无法打开文件夹，请确认路径仍然存在");
    } catch {
      showToast("无法打开文件夹");
    }
  }

  async function deleteSelectedProject(): Promise<string | null> {
    if (!deleteTarget) return "项目不存在";
    try {
      const response = await fetch(`/api/projects/${deleteTarget.id}`, { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) return payload?.error?.message ?? "删除失败";
      showToast("项目已删除，文件夹内容已保留");
      setDeleteTarget(null);
      router.push("/");
      router.refresh();
      return null;
    } catch {
      return "删除失败，请重试";
    }
  }

  return (
    <aside
      className={`flex h-dvh shrink-0 flex-col border-r-[.5px] border-line-subtle bg-surface-secondary transition-[width] duration-180 ease-sidebar ${
        collapsed ? "md:w-16" : "md:w-60"
      } ${
        mobileOpen
          ? "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:flex max-md:w-60"
          : "hidden md:flex md:sticky md:top-0"
      }`}
      data-collapsed={collapsed ? "true" : "false"}
      data-mobile-open={mobileOpen ? "true" : "false"}
    >
      <div className="flex h-14 items-center justify-between px-3">
        <Link href="/" className="flex min-w-0 items-center gap-2 rounded-m">
          <span className="grid h-5 w-5 shrink-0 place-items-center rounded-xs bg-brand text-white">
            <SparkIcon size={12} />
          </span>
          {!collapsed ? (
            <span className="nav-label hidden truncate text-h3 font-semibold text-ink-primary md:inline">
              Atoms
            </span>
          ) : null}
        </Link>
        <span className="hidden md:inline-flex">
          <IconButton
            label={collapsed ? "展开侧栏" : "收起侧栏"}
            size="sm"
            onClick={() => setCollapsed((value) => !value)}
          >
            <PanelIcon size={14} />
          </IconButton>
        </span>
      </div>

      <nav aria-label="主导航" className="flex-1 overflow-y-auto px-3 pb-3">
        <NavLink
          href="/"
          label="首页"
          icon={<HomeIcon />}
          active={pathname === "/"}
          collapsed={collapsed}
        />

        <section className="mt-4" aria-labelledby="sidebar-projects-heading">
          <div className="flex h-7 items-center justify-between pl-2.5">
            {!collapsed ? (
              <h2
                id="sidebar-projects-heading"
                className="nav-label-block hidden text-micro uppercase tracking-[0.04em] text-ink-tertiary md:block"
              >
                项目
              </h2>
            ) : null}
            {!collapsed ? (
              <span className="md-only-action hidden md:inline-flex">
                <IconButton
                  label="新建项目"
                  size="sm"
                  onClick={() => setDialogOpen(true)}
                >
                  <PlusIcon size={14} />
                </IconButton>
              </span>
            ) : null}
          </div>

          {projects.length === 0 ? (
            !collapsed ? (
              <p className="nav-label-block hidden px-2.5 py-1 text-caption text-ink-tertiary md:block">
                还没有项目
              </p>
            ) : null
          ) : (
            <ul className="space-y-0.5" aria-label="项目列表">
              {projects.map((project) => {
                const isExpanded = expanded.has(project.id);
                const active =
                  pathname === `/projects/${project.id}` || taskProjectId === project.id;
                const folderOk = project.folderStatus === "ok";
                return (
                  <li key={project.id}>
                    <div
                      className={`group/row relative flex h-8 items-center rounded-m pr-1 text-small transition-colors duration-120 hover:bg-hover ${
                        active ? "bg-brand-tint8" : ""
                      }`}
                      data-project-menu={menuFor === project.id ? "open" : undefined}
                    >
                      {active ? (
                        <span className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-brand" />
                      ) : null}

                      {!collapsed ? (
                        <button
                          type="button"
                          aria-label={isExpanded ? `收起「${project.name}」任务` : `展开「${project.name}」任务`}
                          aria-expanded={isExpanded}
                          onClick={() => toggleProject(project.id)}
                          className="row-chevron ml-0.5 hidden h-5 w-5 shrink-0 items-center justify-center rounded-xs text-ink-tertiary transition-transform duration-160 hover:text-ink-primary md:inline-flex"
                        >
                          <ChevronRightIcon
                            size={12}
                            className={isExpanded ? "rotate-90" : ""}
                          />
                        </button>
                      ) : null}

                      <Link
                        href={`/projects/${project.id}`}
                        className="flex min-w-0 flex-1 items-center gap-1.5 py-1 pl-1"
                        title={project.name}
                      >
                        <span className="relative flex h-4 w-4 shrink-0 items-center justify-center">
                          <FolderIcon size={16} className="text-ink-secondary" />
                          <StatusDot
                            status={project.folderStatus}
                            label={folderStatusLabel(project.folderStatus)}
                            hideWhenOk
                            className="absolute -bottom-0.5 -right-0.5 ring-2 ring-surface-secondary"
                          />
                        </span>
                        {!collapsed ? (
                          <span className="nav-label hidden min-w-0 truncate text-small font-medium text-ink-primary md:inline">
                            {project.name}
                          </span>
                        ) : null}
                      </Link>

                      {!collapsed ? (
                        <span className="row-actions hidden items-center gap-0.5 opacity-0 transition-opacity duration-120 group-hover/row:opacity-100 group-focus-within/row:opacity-100 md:flex">
                          <IconButton
                            label={
                              folderOk
                                ? `在「${project.name}」中新建任务`
                                : "请先恢复项目文件夹"
                            }
                            size="sm"
                            disabled={!folderOk || creatingTaskFor !== null}
                            onClick={() => void createTask(project)}
                          >
                            <PlusIcon size={14} />
                          </IconButton>
                          <IconButton
                            label={`项目操作「${project.name}」`}
                            size="sm"
                            onClick={() =>
                              setMenuFor((current) =>
                                current === project.id ? null : project.id,
                              )
                            }
                          >
                            <DotsIcon size={14} />
                          </IconButton>
                        </span>
                      ) : null}

                      {menuFor === project.id && !collapsed ? (
                        <div
                          role="menu"
                          aria-label={`项目操作「${project.name}」`}
                          onKeyDown={handleMenuKeyDown}
                          className="absolute right-1 top-7 z-50 w-56 rounded-l bg-surface-elevated p-1 shadow-pop animate-enter"
                        >
                          <MenuItem
                            onClick={() => {
                              setMenuFor(null);
                              setEditTarget(project);
                            }}
                          >
                            编辑项目
                          </MenuItem>
                          <MenuItem
                            onClick={() => {
                              setMenuFor(null);
                              setRebindTarget(project);
                            }}
                          >
                            重新绑定文件夹
                          </MenuItem>
                          <MenuItem onClick={() => void openInFileManager(project)}>
                            在文件管理器中打开
                          </MenuItem>
                          <MenuItem
                            danger
                            onClick={() => {
                              setMenuFor(null);
                              setDeleteTarget(project);
                            }}
                          >
                            删除项目
                          </MenuItem>
                        </div>
                      ) : null}
                    </div>

                    {isExpanded && !collapsed ? (
                      <ul className="ml-5 border-l-[.5px] border-line-subtle pl-1 md:block">
                        {project.tasks.length === 0 ? (
                          <li className="nav-label-block hidden px-2 py-1 text-caption text-ink-tertiary md:block">
                            还没有任务
                          </li>
                        ) : (
                          project.tasks.map((task) => {
                            const taskActive = pathname === `/tasks/${task.id}`;
                            return (
                              <li key={task.id}>
                                <Link
                                  href={`/tasks/${task.id}`}
                                  aria-current={taskActive ? "page" : undefined}
                                  className={`relative flex h-7 items-center rounded-m px-2 text-small text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary ${
                                    taskActive ? "bg-brand-tint8 text-ink-primary" : ""
                                  }`}
                                >
                                  {taskActive ? (
                                    <span className="absolute inset-y-1 left-0 w-0.5 rounded-full bg-brand" />
                                  ) : null}
                                  <span className="truncate">{task.title}</span>
                                </Link>
                              </li>
                            );
                          })
                        )}
                        {project.taskCount > project.tasks.length ? (
                          <li>
                            <button
                              type="button"
                              onClick={() => setDrawerTarget(project)}
                              className="flex h-7 w-full items-center rounded-m px-2 text-caption text-ink-tertiary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
                            >
                              查看全部
                            </button>
                          </li>
                        ) : null}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="mt-4">
          <NavLink
            href="/schedules"
            label="定时任务"
            icon={<CalendarIcon />}
            active={pathname === "/schedules"}
            collapsed={collapsed}
          />
        </div>
      </nav>

      <NewProjectDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        onCreated={(project) => {
          setDialogOpen(false);
          router.push(`/projects/${project.id}`);
          router.refresh();
        }}
      />

      <ProjectEditDialog
        project={editTarget}
        open={editTarget !== null}
        onClose={() => setEditTarget(null)}
        onSaved={() => {
          setEditTarget(null);
          router.refresh();
        }}
      />

      <ProjectRebindDialog
        project={rebindTarget}
        open={rebindTarget !== null}
        onClose={() => setRebindTarget(null)}
        onRebound={() => {
          setRebindTarget(null);
          router.refresh();
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title={deleteTarget ? `删除项目「${deleteTarget.name}」？` : "删除项目"}
        description={
          deleteTarget ? (
            <>
              该项目下有 {deleteTarget.taskCount} 个任务。应用内记录会删除，
              <strong className="font-medium text-ink-primary">文件夹内容不会被删除</strong>。
            </>
          ) : null
        }
        confirmLabel="删除项目"
        destructive
        onConfirm={deleteSelectedProject}
        onClose={() => setDeleteTarget(null)}
      />

      <TaskDrawer
        project={drawerTarget}
        open={drawerTarget !== null}
        onClose={() => setDrawerTarget(null)}
      />
    </aside>
  );
}

function MenuItem({
  children,
  onClick,
  danger = false,
}: {
  children: ReactNode;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className={`flex h-8 w-full items-center rounded-m px-2.5 text-left text-small transition-colors duration-120 hover:bg-hover ${
        danger ? "text-danger" : "text-ink-primary"
      }`}
    >
      {children}
    </button>
  );
}

function NavLink({
  href,
  label,
  icon,
  active,
  collapsed,
}: {
  href: string;
  label: string;
  icon: ReactNode;
  active: boolean;
  collapsed: boolean;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      title={label}
      className={`flex h-9 items-center gap-2.5 rounded-m px-2.5 text-small font-medium transition-colors duration-120 ${
        active
          ? "bg-brand-tint8 text-ink-primary shadow-selected"
          : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
      }`}
    >
      <span className={`grid h-4 w-4 shrink-0 place-items-center ${active ? "text-brand" : ""}`}>
        {icon}
      </span>
      {!collapsed ? (
        <span className="nav-label hidden truncate md:inline">{label}</span>
      ) : null}
    </Link>
  );
}
