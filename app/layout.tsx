import type { Metadata } from "next";
import type { ReactNode } from "react";
import { IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import "@/app/globals.css";
import { AppShell } from "@/components/app-shell";
import type { SidebarProject } from "@/components/sidebar";
import { Toaster } from "@/components/toast";
import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";
import { listProjects } from "@/lib/projects";

const sans = IBM_Plex_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-plex-sans",
  display: "swap",
});

const mono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400"],
  variable: "--font-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Atoms",
  description: "本地多 Agent 协作工作台 Demo",
};

export const dynamic = "force-dynamic";

export default function RootLayout({ children }: { children: ReactNode }) {
  const db = getDb();
  const projects = listProjects(db);
  const archivedProjects = listProjects(db, { archived: "only" });
  const conversations = listConversations(db, { limit: 500 });
  const archivedConversations = listConversations(db, { limit: 500, archived: "only" });
  const sidebarProjects: SidebarProject[] = projects.map((project) => ({
    ...project,
    tasks: conversations
      .filter((conversation) => conversation.projectId === project.id)
      .slice(0, 5)
      .map((conversation) => ({
        id: conversation.id,
        title: conversation.title,
        updatedAt: conversation.updatedAt,
        messageCount: conversation.messageCount,
        runStatus: conversation.latestRunStatus,
      })),
  }));
  const sidebarChats = listConversations(db, { limit: 30, standalone: true }).map(
    (conversation) => ({
      id: conversation.id,
      title: conversation.title,
      projectName: conversation.projectName,
      updatedAt: conversation.updatedAt,
      messageCount: conversation.messageCount,
      runStatus: conversation.latestRunStatus,
    }),
  );
  const sidebarArchivedProjects: SidebarProject[] = archivedProjects.map((project) => ({
    ...project,
    tasks: [],
  }));
  const sidebarArchivedChats = archivedConversations.map((conversation) => ({
    id: conversation.id,
    title: conversation.title,
    projectName: conversation.projectName,
    updatedAt: conversation.updatedAt,
    messageCount: conversation.messageCount,
    runStatus: conversation.latestRunStatus,
  }));

  return (
    <html lang="zh-CN" className={`${sans.variable} ${mono.variable}`}>
      <body>
        <AppShell
          projects={sidebarProjects}
          chats={sidebarChats}
          archivedProjects={sidebarArchivedProjects}
          archivedChats={sidebarArchivedChats}
        >
          {children}
        </AppShell>
        <Toaster />
      </body>
    </html>
  );
}
