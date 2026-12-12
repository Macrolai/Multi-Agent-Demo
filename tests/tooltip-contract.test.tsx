// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { IconButton } from "@/components/icon-button";

function rect(partial: Partial<DOMRect>): DOMRect {
  return {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    toJSON: () => ({}),
    ...partial,
  } as DOMRect;
}

/**
 * 契约测试：AGENTS.md §1.5「浮层与 Tooltip 规范」的可执行守卫。
 * 修改 IconButton 或新增 Tooltip 入口后，这些用例必须继续通过。
 */
describe("tooltip contract", () => {
  it("portals tooltips out of clipping containers onto the fixed top layer", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <div style={{ overflow: "hidden", width: 80, height: 32 }}>
        <IconButton label="测试提示">
          <span>+</span>
        </IconButton>
      </div>,
    );

    expect(container.querySelector('[role="tooltip"]')).toBeNull();
    await user.hover(screen.getByRole("button", { name: "测试提示" }));

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.parentElement).toBe(document.body);
    expect(container.contains(tooltip)).toBe(false);
    expect(tooltip).toHaveClass("fixed", "z-[120]");
    expect(tooltip).not.toHaveClass("whitespace-nowrap");
  });

  it("clamps and flips long tooltips at the viewport edges", async () => {
    const user = userEvent.setup();
    const label = "这是一段很长的提示文案用于验证浏览器视口边缘不会被截断";
    const original = HTMLElement.prototype.getBoundingClientRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "tooltip") {
          return rect({ width: 300, height: 120, left: 0, top: 0, right: 300, bottom: 120 });
        }
        if (this.getAttribute("aria-label") === label) {
          return rect({
            left: window.innerWidth - 40,
            top: window.innerHeight - 44,
            width: 20,
            height: 20,
            right: window.innerWidth - 20,
            bottom: window.innerHeight - 24,
          });
        }
        return original.call(this);
      });

    try {
      render(
        <IconButton label={label}>
          <span>+</span>
        </IconButton>,
      );
      await user.hover(screen.getByRole("button", { name: label }));
      const tooltip = await screen.findByRole("tooltip");
      await waitFor(() => expect(tooltip.style.visibility).toBe("visible"));

      const left = Number.parseFloat(tooltip.style.left);
      const top = Number.parseFloat(tooltip.style.top);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + 300).toBeLessThanOrEqual(window.innerWidth - 8);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top + 120).toBeLessThanOrEqual(window.innerHeight - 8);
      expect(top).toBeLessThan(window.innerHeight - 44);
      expect(tooltip.style.maxWidth).toBe("min(18rem, calc(100vw - 16px))");
      expect(tooltip).toHaveClass("whitespace-normal", "break-words");
      expect(tooltip).toHaveTextContent(label);
    } finally {
      spy.mockRestore();
    }
  });

  it("flips a right-side tooltip to the left when it would overflow", async () => {
    const user = userEvent.setup();
    const label = "右侧提示";
    const original = HTMLElement.prototype.getBoundingClientRect;
    const spy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("role") === "tooltip") {
          return rect({ width: 300, height: 40, left: 0, top: 0, right: 300, bottom: 40 });
        }
        if (this.getAttribute("aria-label") === label) {
          return rect({
            left: window.innerWidth - 40,
            top: 100,
            width: 20,
            height: 20,
            right: window.innerWidth - 20,
            bottom: 120,
          });
        }
        return original.call(this);
      });

    try {
      render(
        <IconButton label={label} tooltipPlacement="right">
          <span>+</span>
        </IconButton>,
      );
      await user.hover(screen.getByRole("button", { name: label }));
      const tooltip = await screen.findByRole("tooltip");
      await waitFor(() => expect(tooltip.style.visibility).toBe("visible"));

      expect(tooltip).toHaveAttribute("data-placement", "right");
      const left = Number.parseFloat(tooltip.style.left);
      expect(left).toBeLessThan(window.innerWidth - 40);
      expect(left + 300).toBeLessThanOrEqual(window.innerWidth - 8);
    } finally {
      spy.mockRestore();
    }
  });

  it("shows the tooltip for a disabled button", async () => {
    const user = userEvent.setup();
    render(
      <IconButton label="不可用操作" disabled>
        <span>+</span>
      </IconButton>,
    );
    const button = screen.getByRole("button", { name: "不可用操作" });
    expect(button).toBeDisabled();

    await user.hover(button);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip).toHaveTextContent("不可用操作");
  });

  it("describes the button while visible and hides on Escape or blur", async () => {
    render(
      <IconButton label="焦点提示">
        <span>+</span>
      </IconButton>,
    );
    const button = screen.getByRole("button", { name: "焦点提示" });
    expect(button).not.toHaveAttribute("title");

    act(() => button.focus());
    const tooltip = await screen.findByRole("tooltip");
    expect(button).toHaveAttribute("aria-describedby", tooltip.id);

    act(() => {
      button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await waitFor(() =>
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument(),
    );
    expect(button).not.toHaveAttribute("aria-describedby");

    act(() => button.blur());
    act(() => button.focus());
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();

    act(() => button.blur());
    await waitFor(() =>
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument(),
    );
  });

  it("keeps tooltip rendering centralized in the portal-based shared component", () => {
    const root = process.cwd();
    const collect = (dir: string): string[] =>
      fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
        const relative = path.join(dir, entry.name);
        if (entry.isDirectory()) return collect(relative);
        return entry.name.endsWith(".tsx") ? [relative] : [];
      });
    const offenders = [...collect("components"), ...collect("app")].filter((file) =>
      /role=["']tooltip["']/.test(fs.readFileSync(path.join(root, file), "utf8")),
    );
    expect(offenders).toEqual([path.join("components", "icon-button.tsx")]);

    const source = fs.readFileSync(path.join(root, "components", "icon-button.tsx"), "utf8");
    expect(source).toContain("createPortal");
    expect(source).toContain("document.body");
    expect(source).toContain("fixed");
    expect(source).toContain("z-[120]");
    expect(source).not.toContain("whitespace-nowrap");
  });
});
