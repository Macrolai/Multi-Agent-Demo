import type { ReactNode } from "react";

interface IconButtonProps {
  label: string;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  size?: "sm" | "md";
  /** Anchor the tooltip to the button's right edge so it stays inside narrow rails. */
  tooltipAlign?: "center" | "end";
  /** Place the tooltip below the button (default) or beside it on the right. */
  tooltipPlacement?: "bottom" | "right";
}

/**
 * 24px icon button with a CSS tooltip. The visible tooltip and the native title
 * both use `label`, so the three project `+` affordances stay distinguishable.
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
  const dimension = size === "sm" ? "h-5 w-5" : "h-6 w-6";
  const tooltipClasses =
    tooltipPlacement === "right"
      ? "left-full top-1/2 ml-2 -translate-y-1/2 origin-left scale-95"
      : `${tooltipAlign === "end" ? "right-0" : "left-1/2 -translate-x-1/2"} top-full mt-1 translate-y-1 scale-95`;
  const revealClasses =
    tooltipPlacement === "right"
      ? "group-hover/icon:scale-100 group-hover/icon:opacity-100 group-focus-visible/icon:scale-100 group-focus-visible/icon:opacity-100"
      : "group-hover/icon:translate-y-0 group-hover/icon:scale-100 group-hover/icon:opacity-100 group-focus-visible/icon:translate-y-0 group-focus-visible/icon:scale-100 group-focus-visible/icon:opacity-100";
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`group/icon press relative inline-flex ${dimension} shrink-0 items-center justify-center rounded-s text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${className}`}
    >
      {children}
      <span
        role="tooltip"
        className={`pointer-events-none absolute z-[90] whitespace-nowrap rounded-s bg-ink-dark px-2 py-1 text-micro font-medium text-ink-inverse opacity-0 shadow-float transition-all duration-150 ease-out-quint ${tooltipClasses} ${revealClasses}`}
      >
        {label}
      </span>
    </button>
  );
}
