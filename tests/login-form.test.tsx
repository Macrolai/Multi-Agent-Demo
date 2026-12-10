// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LoginForm } from "@/components/login-form";

const nav = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/login" }));

beforeEach(() => {
  nav.replace.mockReset();
  nav.refresh.mockReset();
  vi.unstubAllGlobals();
});

describe("login form", () => {
  it("posts credentials and enters the workspace", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { username: "atoms" } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<LoginForm />);

    await user.type(screen.getByLabelText("用户名"), "atoms");
    await user.type(screen.getByLabelText("密码"), "atoms");
    await user.click(screen.getByRole("button", { name: "登录" }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "atoms", password: "atoms" }),
      }),
    );
    await waitFor(() => expect(nav.replace).toHaveBeenCalledWith("/"));
    expect(nav.refresh).toHaveBeenCalled();
  });

  it("shows the server error and stays on the login page", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: { code: "invalid_credentials", message: "用户名或密码不正确" } }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<LoginForm />);

    await user.type(screen.getByLabelText("用户名"), "atoms");
    await user.type(screen.getByLabelText("密码"), "wrong");
    await user.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("用户名或密码不正确");
    expect(nav.replace).not.toHaveBeenCalled();
  });
});
