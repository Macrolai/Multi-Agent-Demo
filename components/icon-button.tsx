import type { ReactNode } from "react";

interface IconButtonProps {
  label: string;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  size?: "sm" | "md";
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
}: IconButtonProps) {
  const dimension = size === "sm" ? "h-5 w-5" : "h-6 w-6";
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`group/icon relative inline-flex ${dimension} shrink-0 items-center justify-center rounded-s text-ink-secondary transition-colors duration-120 hover:bg-hover hover:text-ink-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${className}`}
    >
      {children}
      <span
        role="tooltip"
        className="pointer-events-none absolute left-1/2 top-full z-[80] mt-1 -translate-x-1/2 whitespace-nowrap rounded-s bg-ink-dark px-2 py-1 text-micro font-medium text-ink-inverse opacity-0 shadow-pop transition-opacity duration-120 group-hover/icon:opacity-100 group-focus-visible/icon:opacity-100"
      >
        {label}
      </span>
    </button>
  );
}
