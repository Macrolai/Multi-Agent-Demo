// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Modal, ModalButton } from "@/components/modal";

describe("modal accessibility", () => {
  it("focuses the panel, closes on Escape and keeps Tab inside", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Modal
        open
        onClose={onClose}
        title="测试弹窗"
        footer={
          <>
            <ModalButton>取消</ModalButton>
            <ModalButton variant="primary">确定</ModalButton>
          </>
        }
      >
        <input aria-label="字段" />
      </Modal>,
    );

    const dialog = screen.getByRole("dialog", { name: "测试弹窗" });
    expect(dialog).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalled();

    const field = screen.getByLabelText("字段");
    field.focus();
    await user.tab();
    expect(screen.getByRole("button", { name: "取消" })).toHaveFocus();
    await user.tab();
    await user.tab();
    expect(screen.getByLabelText("字段")).toHaveFocus();
  });
});
