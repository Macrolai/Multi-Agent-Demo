// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppShell, MobileMenuButton } from "@/components/app-shell";
import type { SidebarProject } from "@/components/sidebar";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const PROJECT: SidebarProject = {
  id: "prj_1",
  name: "官网改版",
  description: null,
  folderPath: "/Users/demo/官网改版",
  folderName: "官网改版",
  folderStatus: "ok",
  boundAt: "2026-12-09T10:00:00Z",
  lastVerifiedAt: "2026-12-09T10:00:00Z",
  createdAt: "2026-12-09T10:00:00Z",
  updatedAt: "2026-12-09T10:00:00Z",
  taskCount: 0,
  lastActivityAt: null,
  tasks: [],
};

describe("app shell mobile navigation", () => {
  it("opens and closes the mobile drawer", async () => {
    const user = userEvent.setup();
    render(
      <AppShell projects={[PROJECT]}>
        <MobileMenuButton />
        <div>content</div>
      </AppShell>,
    );

    const aside = screen.getByRole("complementary");
    expect(aside).toHaveAttribute("data-mobile-open", "false");

    await user.click(screen.getByRole("button", { name: "打开导航" }));
    expect(aside).toHaveAttribute("data-mobile-open", "true");

    await user.click(screen.getByRole("button", { name: "关闭导航遮罩" }));
    expect(aside).toHaveAttribute("data-mobile-open", "false");
  });
});
