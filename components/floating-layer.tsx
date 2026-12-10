"use client";

import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

type Alignment = "start" | "end";

interface FloatingLayerProps {
  open: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
  /** Align the panel's start (left) or end (right) edge with the anchor. */
  align?: Alignment;
  /** Match the anchor's width (used by select triggers). */
  matchAnchorWidth?: boolean;
  offset?: number;
  id?: string;
  role?: string;
  ariaLabel?: string;
  panelClassName?: string;
}

/**
 * Portals an overlay to <body> and positions it against an anchor element.
 * Portaling keeps menus and dropdowns out of scrolling containers (the sidebar
 * nav and modal panels clip absolutely positioned children), while the fixed
 * coordinates let the layer flip above the anchor when there is no room below.
 */
export function FloatingLayer({
  open,
  anchor,
  onClose,
  children,
  align = "start",
  matchAnchorWidth = false,
  offset = 6,
  id,
  role,
  ariaLabel,
  panelClassName = "",
}: FloatingLayerProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [mounted, setMounted] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number; width?: number } | null>(
    null,
  );

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }
    function update() {
      const panel = panelRef.current;
      if (!anchor || !panel) return;
      const rect = anchor.getBoundingClientRect();
      const width = panel.offsetWidth;
      const height = panel.offsetHeight;
      const viewportWidth = window.innerWidth;
      const viewportHeight = window.innerHeight;
      const spaceBelow = viewportHeight - rect.bottom;
      const placeAbove = height > 0 && spaceBelow < height + offset && rect.top > spaceBelow;
      const top = placeAbove ? rect.top - height - offset : rect.bottom + offset;
      const rawLeft = align === "end" ? rect.right - width : rect.left;
      const left = Math.max(8, Math.min(rawLeft, viewportWidth - width - 8));
      setPosition({
        top: Math.max(8, Math.min(top, viewportHeight - height - 8)),
        left: Number.isFinite(left) ? left : 8,
        width: matchAnchorWidth ? rect.width : undefined,
      });
    }
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && panelRef.current) {
      observer = new ResizeObserver(update);
      observer.observe(panelRef.current);
    }
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      observer?.disconnect();
    };
  }, [open, anchor, align, matchAnchorWidth, offset]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target) || anchor?.contains(target)) return;
      onCloseRef.current();
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    }
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, anchor]);

  if (!open || !mounted) return null;

  return createPortal(
    <div
      ref={panelRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      data-floating-root=""
      className={`fixed z-[70] ${panelClassName}`}
      style={{
        top: position?.top ?? 0,
        left: position?.left ?? 0,
        width: position?.width,
        visibility: position ? "visible" : "hidden",
      }}
    >
      {children}
    </div>,
    document.body,
  );
}
