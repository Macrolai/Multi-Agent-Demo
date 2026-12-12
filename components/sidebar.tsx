"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  CalendarIcon,
  ChatIcon,
  ChevronRightIcon,
  DotsIcon,
  FolderIcon,
  HomeIcon,
  PanelIcon,
  PlusIcon,
  SettingsIcon,
  SparkIcon,
} from "@/components/icons";
import { IconButton } from "@/components/icon-button";
import { ConversationActions } from "@/components/conversation-actions";
import { RunActivityIndicator } from "@/components/run-activity";
import { FloatingLayer } from "@/components/floating-layer";
import { NewProjectDialog } from "@/components/new-project-dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ProjectEditDialog } from "@/components/project-edit-dialog";
import { ProjectRebindDialog } from "@/components/project-rebind-dialog";
import { StatusDot } from "@/components/status-dot";
import { TaskDrawer } from "@/components/task-drawer";
import { showToast } from "@/components/toast";
import { folderStatusLabel } from "@/lib/folder-status";
import type { ProjectSummary } from "@/lib/projects";
import type { RunStatus } from "@/lib/runs";

export interface SidebarTask {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  runStatus?: RunStatus | null;
}

export interface SidebarProject extends ProjectSummary {
  tasks: SidebarTask[];
}

/** 没有归属项目的聊天记录，统一挂在侧栏“聊天”菜单下。 */
export interface SidebarChat {
  id: string;
  title: string;
  updatedAt: string;
  messageCount: number;
  projectName?: string | null;
  runStatus?: RunStatus | null;
}

export function Sidebar({
  projects,
  chats = [],
  archivedProjects = [],
  archivedChats = [],
  mobileOpen = false,
  onMobileClose = () => {},
}: {
  projects: SidebarProject[];
  chats?: SidebarChat[];
  archivedProjects?: SidebarProject[];
  archivedChats?: SidebarChat[];
  mobileOpen?: boolean;
  onMobileClose?: () => void;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [collapsed, setCollapsed] = useState(false);
  const [projectsCollapsed, setProjectsCollapsed] = useState(false);
  const [chatsCollapsed, setChatsCollapsed] = useState(false);
  const [archivedCollapsed, setArchivedCollapsed] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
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
      document.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]')?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [menuFor]);

  function closeMenu() {
    setMenuFor(null);
    setMenuAnchor(null);
  }

  function toggleProject(projectId: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  // The icon rail only shows project icons, so projects start folded again
  // after the sidebar collapses instead of keeping an expanded task list.
  function collapseSidebar() {
    setExpanded(new Set());
    setCollapsed(true);
  }

  // The collapsed rail exposes a single project entry that restores the list.
  function openProjectsFromRail() {
    setProjectsCollapsed(false);
    setCollapsed(false);
  }

  // Same single-entry pattern for project-less conversations.
  function openChatsFromRail() {
    setChatsCollapsed(false);
    setCollapsed(false);
  }

  function startDraftTask(project: SidebarProject) {
    if (project.folderStatus !== "ok") return;
    if (pathname !== `/projects/${project.id}`) {
      router.push(`/projects/${project.id}`);
      return;
    }
    window.dispatchEvent(new CustomEvent("atoms:focus-composer"));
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
    closeMenu();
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

  async function logout() {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      router.replace("/login");
      router.refresh();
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

  async function changeProjectArchive(project: SidebarProject, archived: boolean) {
    closeMenu();
    try {
      const response = await fetch(`/api/projects/${project.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived }),
      });
      if (!response.ok) {
        showToast(archived ? "归档失败，请重试" : "恢复失败，请重试");
        return;
      }
      showToast(archived ? "项目已归档" : "项目已恢复");
      if (archived && pathname === `/projects/${project.id}`) router.push("/");
      router.refresh();
    } catch {
      showToast(archived ? "归档失败" : "恢复失败");
    }
  }

  const menuProject = menuFor
    ? (projects.find((project) => project.id === menuFor) ?? null)
    : null;
  const projectsActive = pathname.startsWith("/projects/");
  const chatsActive = chats.some((chat) => pathname === `/tasks/${chat.id}`);

  return (
    <aside
      className={`relative flex h-dvh shrink-0 flex-col border-r-[.5px] border-line-subtle bg-surface-secondary transition-[width] duration-180 ease-sidebar md:z-20 ${
        collapsed ? "md:w-16 md:gap-y-2" : "md:w-60"
      } ${
        mobileOpen
          ? "max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:flex max-md:w-60"
          : "hidden md:flex md:sticky md:top-0"
      }`}
      data-collapsed={collapsed ? "true" : "false"}
      data-mobile-open={mobileOpen ? "true" : "false"}
    >
      <div
        className={`relative flex items-center px-3 ${
          collapsed ? "h-9 justify-center" : "h-14 justify-between"
        }`}
      >
        {collapsed ? (
          <IconButton
            label="展开侧栏"
            size="sm"
            tooltipPlacement="right"
            onClick={() => setCollapsed(false)}
          >
            <span className="logo-expand-logo absolute inset-0 grid place-items-center rounded-xs bg-gradient-to-br from-[#5b7bff] to-brand text-white shadow-brand transition-opacity duration-140 group-hover/icon:opacity-0 group-focus-visible/icon:opacity-0">
              <SparkIcon size={12} />
            </span>
            <PanelIcon
              size={14}
              className="logo-expand-icon relative opacity-0 transition-opacity duration-140 group-hover/icon:opacity-100 group-focus-visible/icon:opacity-100"
            />
          </IconButton>
        ) : (
          <>
            <Link href="/" className="group/logo flex min-w-0 items-center gap-2 rounded-m">
              <span className="grid h-5 w-5 shrink-0 place-items-center rounded-xs bg-gradient-to-br from-[#5b7bff] to-brand text-white shadow-brand transition-transform duration-200 ease-out-quint group-hover/logo:scale-105">
                <SparkIcon size={12} />
              </span>
              <span className="nav-label hidden truncate text-h3 font-semibold tracking-[-0.01em] text-ink-primary md:inline">
                Atoms
              </span>
            </Link>
            <span className="hidden md:inline-flex">
              <IconButton
                label="收起侧栏"
                size="sm"
                tooltipAlign="end"
                onClick={collapseSidebar}
              >
                <PanelIcon size={14} />
              </IconButton>
            </span>
          </>
        )}
      </div>

      <nav
        aria-label="主导航"
        className={`flex-1 overflow-y-auto px-3 pb-3 ${collapsed ? "flex flex-col gap-2" : ""}`}
      >
        <NavLink
          href="/"
          label="首页"
          icon={<HomeIcon />}
          active={pathname === "/"}
          collapsed={collapsed}
        />

        <section
          className={collapsed ? (projects.length === 0 ? "hidden" : "") : "mt-4"}
          aria-labelledby="sidebar-projects-heading"
        >
          <h2 id="sidebar-projects-heading" className="sr-only">
            项目
          </h2>
          {collapsed && projects.length > 0 ? (
            <button
              type="button"
              aria-label="项目"
              title="项目"
              onClick={openProjectsFromRail}
              className={`group/nav relative flex h-9 w-full items-center justify-center rounded-m transition-colors duration-140 focus-visible:shadow-focus focus-visible:outline-none ${
                projectsActive
                  ? "bg-brand-tint8 text-ink-primary shadow-selected"
                  : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
              }`}
            >
              {projectsActive ? (
                <span className="absolute inset-y-2 left-0 w-0.5 animate-fade rounded-full bg-brand" />
              ) : null}
              <span
                className={`grid h-4 w-4 place-items-center transition-transform duration-200 ease-out-quint group-hover/nav:scale-105 ${
                  projectsActive ? "text-brand" : ""
                }`}
              >
                <FolderIcon size={16} />
              </span>
            </button>
          ) : null}
          {!collapsed ? (
            <div className="flex h-9 items-center justify-between gap-1">
              <button
                type="button"
                aria-expanded={!projectsCollapsed}
                aria-controls="sidebar-projects-list"
                aria-label={projectsCollapsed ? "展开项目" : "收起项目"}
                title={projectsCollapsed ? "展开项目" : "收起项目"}
                onClick={() => setProjectsCollapsed((value) => !value)}
                className="group/section flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-m px-2.5 text-small font-medium text-ink-secondary transition-colors duration-140 hover:bg-hover hover:text-ink-primary focus-visible:shadow-focus focus-visible:outline-none"
              >
                <span className="grid h-4 w-4 shrink-0 place-items-center">
                  <FolderIcon size={16} />
                </span>
                <span className="min-w-0 flex-1 truncate text-left">项目</span>
                <ChevronRightIcon
                  size={12}
                  className={`shrink-0 text-ink-tertiary transition-transform duration-200 ease-out-quint ${
                    projectsCollapsed ? "" : "rotate-90"
                  }`}
                />
              </button>
              <span className="md-only-action hidden md:inline-flex">
                <IconButton
                  label="新建项目"
                  size="sm"
                  tooltipAlign="end"
                  onClick={() => setDialogOpen(true)}
                >
                  <PlusIcon size={14} />
                </IconButton>
              </span>
            </div>
          ) : null}

          {projects.length === 0 ? (
            !collapsed && !projectsCollapsed ? (
              <p className="nav-label-block hidden px-2.5 py-1 text-caption text-ink-tertiary md:block">
                还没有项目
              </p>
            ) : null
          ) : !projectsCollapsed && !collapsed ? (
            <ul
              id="sidebar-projects-list"
              className="animate-enter space-y-0.5"
              aria-label="项目列表"
            >
              {projects.map((project) => {
                const isExpanded = expanded.has(project.id);
                const active = pathname === `/projects/${project.id}`;
                const folderOk = project.folderStatus === "ok";
                return (
                  <li key={project.id}>
                    <div
                      className={`group/row relative flex h-8 items-center rounded-m text-small transition-colors duration-140 hover:bg-hover ${
                        collapsed ? "justify-center" : "pr-1"
                      } ${active ? "bg-brand-tint8" : ""}`}
                    >
                      {active ? (
                        <span className="absolute inset-y-1.5 left-0 w-0.5 animate-fade rounded-full bg-brand" />
                      ) : null}

                      {!collapsed ? (
                        <button
                          type="button"
                          aria-label={isExpanded ? `收起「${project.name}」任务` : `展开「${project.name}」任务`}
                          aria-expanded={isExpanded}
                          onClick={() => toggleProject(project.id)}
                          className="row-chevron ml-0.5 hidden h-5 w-5 shrink-0 items-center justify-center rounded-xs text-ink-tertiary transition-colors duration-120 hover:text-ink-primary md:inline-flex"
                        >
                          <ChevronRightIcon
                            size={12}
                            className={`transition-transform duration-200 ease-out-quint ${isExpanded ? "rotate-90" : ""}`}
                          />
                        </button>
                      ) : null}

                      <Link
                        href={`/projects/${project.id}`}
                        aria-label={project.name}
                        className={`flex min-w-0 flex-1 items-center gap-1.5 py-1 ${
                          collapsed ? "justify-center" : "pl-1"
                        }`}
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
                        <span className="row-actions hidden items-center gap-0.5 opacity-0 transition-all duration-140 group-hover/row:translate-x-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 md:flex md:translate-x-1">
                          <IconButton
                            label={
                              folderOk
                                ? `在「${project.name}」中新建任务`
                                : "请先恢复项目文件夹"
                            }
                            size="sm"
                            tooltipAlign="end"
                            disabled={!folderOk}
                            onClick={() => startDraftTask(project)}
                          >
                            <PlusIcon size={14} />
                          </IconButton>
                          <IconButton
                            label={`项目操作「${project.name}」`}
                            size="sm"
                            tooltipAlign="end"
                            onClick={(event) => {
                              if (menuFor === project.id) {
                                closeMenu();
                              } else {
                                setMenuFor(project.id);
                                setMenuAnchor(event.currentTarget);
                              }
                            }}
                          >
                            <DotsIcon size={14} />
                          </IconButton>
                        </span>
                      ) : null}
                    </div>

                    {isExpanded && !collapsed ? (
                      <ul className="ml-5 animate-enter border-l-[.5px] border-line-subtle pl-1 md:block">
                        {project.tasks.length === 0 ? (
                          <li className="nav-label-block hidden px-2 py-1 text-caption text-ink-tertiary md:block">
                            还没有任务
                          </li>
                        ) : (
                          project.tasks.map((task) => (
                            <ConversationRow
                              key={task.id}
                              conversation={task}
                              active={pathname === `/tasks/${task.id}`}
                            />
                          ))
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
          ) : null}
        </section>

        <section
          className={collapsed ? (chats.length === 0 ? "hidden" : "") : "mt-4"}
          aria-labelledby="sidebar-chats-heading"
        >
          <h2 id="sidebar-chats-heading" className="sr-only">
            聊天
          </h2>
          {collapsed && chats.length > 0 ? (
            <button
              type="button"
              aria-label="聊天"
              title="聊天"
              onClick={openChatsFromRail}
              className={`group/nav relative flex h-9 w-full items-center justify-center rounded-m transition-colors duration-140 focus-visible:shadow-focus focus-visible:outline-none ${
                chatsActive
                  ? "bg-brand-tint8 text-ink-primary shadow-selected"
                  : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
              }`}
            >
              {chatsActive ? (
                <span className="absolute inset-y-2 left-0 w-0.5 animate-fade rounded-full bg-brand" />
              ) : null}
              <span
                className={`grid h-4 w-4 place-items-center transition-transform duration-200 ease-out-quint group-hover/nav:scale-105 ${
                  chatsActive ? "text-brand" : ""
                }`}
              >
                <ChatIcon size={16} />
              </span>
            </button>
          ) : null}
          {!collapsed ? (
            <>
              <div className="flex h-9 items-center justify-between gap-1">
                <button
                  type="button"
                  aria-expanded={!chatsCollapsed}
                  aria-controls="sidebar-chats-list"
                  aria-label={chatsCollapsed ? "展开聊天" : "收起聊天"}
                  title={chatsCollapsed ? "展开聊天" : "收起聊天"}
                  onClick={() => setChatsCollapsed((value) => !value)}
                  className="group/section flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-m px-2.5 text-small font-medium text-ink-secondary transition-colors duration-140 hover:bg-hover hover:text-ink-primary focus-visible:shadow-focus focus-visible:outline-none"
                >
                  <span className="grid h-4 w-4 shrink-0 place-items-center">
                    <ChatIcon size={16} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-left">聊天</span>
                  <ChevronRightIcon
                    size={12}
                    className={`shrink-0 text-ink-tertiary transition-transform duration-200 ease-out-quint ${
                      chatsCollapsed ? "" : "rotate-90"
                    }`}
                  />
                </button>
              </div>

              {chats.length === 0 ? (
                !chatsCollapsed ? (
                  <p className="nav-label-block hidden px-2.5 py-1 text-caption text-ink-tertiary md:block">
                    还没有聊天
                  </p>
                ) : null
              ) : !chatsCollapsed ? (
                <ul
                  id="sidebar-chats-list"
                  className="animate-enter space-y-0.5"
                  aria-label="聊天列表"
                >
                  {chats.map((chat) => (
                    <ConversationRow
                      key={chat.id}
                      conversation={chat}
                      active={pathname === `/tasks/${chat.id}`}
                    />
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}
        </section>

        {!collapsed && (archivedProjects.length > 0 || archivedChats.length > 0) ? (
          <section className="mt-4" aria-labelledby="sidebar-archived-heading">
            <h2 id="sidebar-archived-heading" className="sr-only">
              已归档
            </h2>
            <div className="flex h-9 items-center justify-between gap-1">
              <button
                type="button"
                aria-expanded={!archivedCollapsed}
                aria-controls="sidebar-archived-list"
                aria-label={archivedCollapsed ? "展开已归档" : "收起已归档"}
                title={archivedCollapsed ? "展开已归档" : "收起已归档"}
                onClick={() => setArchivedCollapsed((value) => !value)}
                className="group/section flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-m px-2.5 text-small font-medium text-ink-secondary transition-colors duration-140 hover:bg-hover hover:text-ink-primary focus-visible:shadow-focus focus-visible:outline-none"
              >
                <span className="grid h-4 w-4 shrink-0 place-items-center">
                  <ArchiveIcon size={16} />
                </span>
                <span className="min-w-0 flex-1 truncate text-left">已归档</span>
                <ChevronRightIcon
                  size={12}
                  className={`shrink-0 text-ink-tertiary transition-transform duration-200 ease-out-quint ${
                    archivedCollapsed ? "" : "rotate-90"
                  }`}
                />
              </button>
            </div>

            {!archivedCollapsed ? (
              <ul
                id="sidebar-archived-list"
                className="animate-enter space-y-0.5"
                aria-label="已归档列表"
              >
                {archivedProjects.map((project) => (
                  <li key={project.id}>
                    <div className="group/row relative flex h-7 items-center rounded-m text-small transition-colors duration-120 hover:bg-hover">
                      <Link
                        href={`/projects/${project.id}`}
                        title={project.name}
                        className="flex min-w-0 flex-1 items-center gap-1.5 px-2 text-ink-secondary transition-colors duration-120 hover:text-ink-primary"
                      >
                        <FolderIcon size={16} className="shrink-0" />
                        <span className="truncate">{project.name}</span>
                      </Link>
                      <button
                        type="button"
                        onClick={() => void changeProjectArchive(project, false)}
                        className="mr-1 shrink-0 rounded-s px-1.5 py-0.5 text-caption text-brand transition-colors duration-120 hover:bg-brand-tint8"
                      >
                        恢复
                      </button>
                    </div>
                  </li>
                ))}
                {archivedChats.map((chat) => (
                  <ConversationRow
                    key={chat.id}
                    conversation={chat}
                    active={pathname === `/tasks/${chat.id}`}
                    archived
                  />
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}

        <div className={collapsed ? "" : "mt-4"}>
          <NavLink
            href="/schedules"
            label="定时任务"
            icon={<CalendarIcon />}
            active={pathname === "/schedules"}
            collapsed={collapsed}
          />
        </div>

        <div className={collapsed ? "" : "mt-4"}>
          <NavLink
            href="/settings"
            label="设置"
            icon={<SettingsIcon />}
            active={pathname === "/settings"}
            collapsed={collapsed}
          />
        </div>
      </nav>

      {!collapsed ? (
        <div className="border-t-[.5px] border-line-subtle p-2">
          <button
            type="button"
            onClick={() => void logout()}
            className="flex h-8 w-full items-center rounded-m px-2.5 text-small text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary"
          >
            退出登录
          </button>
        </div>
      ) : null}

      <FloatingLayer
        open={menuProject !== null && menuAnchor !== null}
        anchor={menuAnchor}
        onClose={closeMenu}
        align="end"
        role="menu"
        ariaLabel={menuProject ? `项目操作「${menuProject.name}」` : "项目操作"}
        panelClassName="w-56 rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle animate-pop"
      >
        {menuProject ? (
          <div onKeyDown={handleMenuKeyDown}>
            <MenuItem
              onClick={() => {
                closeMenu();
                setEditTarget(menuProject);
              }}
            >
              编辑项目
            </MenuItem>
            <MenuItem
              onClick={() => {
                closeMenu();
                setRebindTarget(menuProject);
              }}
            >
              重新绑定文件夹
            </MenuItem>
            <MenuItem onClick={() => void openInFileManager(menuProject)}>
              在文件管理器中打开
            </MenuItem>
            <MenuItem onClick={() => void changeProjectArchive(menuProject, true)}>
              归档项目
            </MenuItem>
            <MenuItem
              danger
              onClick={() => {
                closeMenu();
                setDeleteTarget(menuProject);
              }}
            >
              删除项目
            </MenuItem>
          </div>
        ) : null}
      </FloatingLayer>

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

function ConversationRow({
  conversation,
  active,
  archived = false,
}: {
  conversation: SidebarChat;
  active: boolean;
  archived?: boolean;
}) {
  return (
    <li>
      <div
        className={`group/row relative flex h-7 items-center rounded-m text-small transition-colors duration-120 hover:bg-hover ${
          active ? "bg-brand-tint8" : ""
        }`}
      >
        {active ? (
          <span className="absolute inset-y-1 left-0 w-0.5 rounded-full bg-brand" />
        ) : null}
        <Link
          href={`/tasks/${conversation.id}`}
          aria-current={active ? "page" : undefined}
          title={conversation.title}
          className={`flex min-w-0 flex-1 items-center px-2 transition-colors duration-120 ${
            active ? "text-ink-primary" : "text-ink-secondary hover:text-ink-primary"
          }`}
        >
          <span className="truncate">{conversation.title}</span>
        </Link>
        <RunActivityIndicator status={conversation.runStatus} className="mr-1" />
        {archived ? (
          <ArchivedConversationRestore conversation={conversation} />
        ) : (
          <span className="mr-1 flex shrink-0 items-center opacity-100 transition-opacity duration-140 md:opacity-0 md:group-hover/row:opacity-100 md:group-focus-within/row:opacity-100">
            <ConversationActions conversation={conversation} />
          </span>
        )}
      </div>
    </li>
  );
}

function ArchivedConversationRestore({
  conversation,
}: {
  conversation: SidebarChat;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function restore() {
    setBusy(true);
    try {
      const response = await fetch(`/api/conversations/${conversation.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ archived: false }),
      });
      if (!response.ok) {
        showToast("恢复失败，请重试");
        return;
      }
      showToast("任务已恢复");
      router.refresh();
    } catch {
      showToast("恢复失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => void restore()}
      className="mr-1 shrink-0 rounded-s px-1.5 py-0.5 text-caption text-brand transition-colors duration-120 hover:bg-brand-tint8 disabled:opacity-50"
    >
      恢复
    </button>
  );
}

function ArchiveIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M2.5 5.5h11v7a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" />
      <path d="M2 2.5h12v3H2z" />
      <path d="M6.5 8.5h3" />
    </svg>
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
      className={`group/nav relative flex h-9 items-center gap-2.5 rounded-m text-small font-medium transition-colors duration-140 ${
        collapsed ? "justify-center px-0" : "px-2.5"
      } ${
        active
          ? "bg-brand-tint8 text-ink-primary shadow-selected"
          : "text-ink-secondary hover:bg-hover hover:text-ink-primary"
      }`}
    >
      {active ? (
        <span className="absolute inset-y-2 left-0 w-0.5 animate-fade rounded-full bg-brand" />
      ) : null}
      <span
        className={`grid h-4 w-4 shrink-0 place-items-center transition-transform duration-200 ease-out-quint group-hover/nav:scale-105 ${
          active ? "text-brand" : ""
        }`}
      >
        {icon}
      </span>
      {!collapsed ? (
        <span className="nav-label hidden truncate md:inline">{label}</span>
      ) : null}
    </Link>
  );
}
