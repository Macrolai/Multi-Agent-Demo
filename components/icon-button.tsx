"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const TOOLTIP_GAP = 6;
const VIEWPORT_PADDING = 8;

interface IconButtonProps {
  label: string;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  size?: "sm" | "md";
  /** Bottom placement aligns to the button's center or right edge. */
  tooltipAlign?: "center" | "end";
  /** Place the tooltip below the button (default) or beside it on the right. */
  tooltipPlacement?: "bottom" | "right";
}

/**
 * 24px icon button with a portal-rendered tooltip.
 *
 * Contract (AGENTS.md §1.5, guarded by tests/tooltip-contract.test.tsx):
 * - portal to document.body and use position: fixed with z-index above menus;
 * - clamp to an 8px viewport padding and flip above / to the left when needed;
 * - wrap long labels (max-width: min(18rem, calc(100vw - 16px))), never nowrap;
 * - disabled buttons still expose their tooltip through the wrapper;
 * - show on hover/focus, hide on leave/blur/click/Escape, link via aria-describedby.
 */
export function IconButton({
  label,
  onClick,
  disabled = false,
  children,
  className = "",
  size = "md",
  tooltipAlign = "center",
  tooltipPlacement = "bottom",
}: IconButtonProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const tooltipId = useId();
  const dimension = size === "sm" ? "h-5 w-5" : "h-6 w-6";

  useEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    function update() {
      const button = buttonRef.current;
      const tooltip = tooltipRef.current;
      if (!button || !tooltip) return;
      const anchor = button.getBoundingClientRect();
      const size = tooltip.getBoundingClientRect();
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;

      let left: number;
      let top: number;
      if (tooltipPlacement === "right") {
        left = anchor.right + TOOLTIP_GAP;
        if (left + size.width > viewportWidth - VIEWPORT_PADDING) {
          left = anchor.left - size.width - TOOLTIP_GAP;
        }
        top = anchor.top + anchor.height / 2 - size.height / 2;
      } else {
        left =
          tooltipAlign === "end"
            ? anchor.right - size.width
            : anchor.left + anchor.width / 2 - size.width / 2;
        top = anchor.bottom + TOOLTIP_GAP;
        const above = anchor.top - size.height - TOOLTIP_GAP;
        if (top + size.height > viewportHeight - VIEWPORT_PADDING && above >= VIEWPORT_PADDING) {
          top = above;
        }
      }

      setPosition({
        left: Math.max(
          VIEWPORT_PADDING,
          Math.min(left, viewportWidth - size.width - VIEWPORT_PADDING),
        ),
        top: Math.max(
          VIEWPORT_PADDING,
          Math.min(top, viewportHeight - size.height - VIEWPORT_PADDING),
        ),
      });
    }

    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, tooltipAlign, tooltipPlacement]);

  const tooltip =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={tooltipRef}
            id={tooltipId}
            role="tooltip"
            data-placement={tooltipPlacement}
            className={`pointer-events-none fixed z-[120] w-max whitespace-normal break-words rounded-s bg-ink-dark px-2 py-1 text-left text-micro font-medium text-ink-inverse shadow-float transition-opacity duration-150 ease-out-quint ${
              position ? "opacity-100" : "opacity-0"
            }`}
            style={{
              left: position?.left ?? 0,
              top: position?.top ?? 0,
              maxWidth: "min(18rem, calc(100vw - 16px))",
              visibility: position ? "visible" : "hidden",
            }}
          >
            {label}
          </div>,
          document.body,
        )
      : null;

  return (
    <span
      className="relative inline-flex shrink-0"
      onPointerEnter={() => setOpen(true)}
      onPointerLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onKeyDown={(event) => {
        if (event.key === "Escape") setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label={label}
        aria-describedby={open ? tooltipId : undefined}
        disabled={disabled}
        onClick={(event) => {
          setOpen(false);
          onClick?.(event);
        }}
        className={`group/icon press relative inline-flex ${dimension} shrink-0 items-center justify-center rounded-s text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${className}`}
      >
        {children}
      </button>
      {tooltip}
    </span>
  );
}
