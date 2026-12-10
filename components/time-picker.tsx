"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { FloatingLayer } from "@/components/floating-layer";
import { ClockIcon } from "@/components/icons";

const HOURS = Array.from({ length: 24 }, (_, index) => index);
const MINUTES = Array.from({ length: 60 }, (_, index) => index);

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function parseTime(value: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(value);
  if (!match) return { hour: 9, minute: 0 };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return {
    hour: Number.isFinite(hour) ? Math.min(23, Math.max(0, hour)) : 9,
    minute: Number.isFinite(minute) ? Math.min(59, Math.max(0, minute)) : 0,
  };
}

type Column = "hour" | "minute";

/**
 * Compact hour/minute picker built on the shared floating layer. The trigger
 * keeps focus while the panel is open; arrow keys move the active column and
 * value, Enter confirms, and the panel flips above the trigger near the
 * viewport edge.
 */
export function TimePicker({
  value,
  onChange,
  id,
  ariaLabel = "时间",
  disabled = false,
}: {
  value: string;
  onChange: (value: string) => void;
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const { hour, minute } = parseTime(value);
  const [open, setOpen] = useState(false);
  const [column, setColumn] = useState<Column>("hour");
  const [activeHour, setActiveHour] = useState(hour);
  const [activeMinute, setActiveMinute] = useState(minute);

  useEffect(() => {
    if (!open) return;
    const active = document.getElementById(
      `${panelId}-${column}-${column === "hour" ? activeHour : activeMinute}`,
    );
    active?.scrollIntoView?.({ block: "nearest" });
  }, [open, column, activeHour, activeMinute, panelId]);

  function openPanel() {
    if (disabled) return;
    setActiveHour(hour);
    setActiveMinute(minute);
    setColumn("hour");
    setOpen(true);
  }

  function commit() {
    onChange(`${pad(activeHour)}:${pad(activeMinute)}`);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function adjust(delta: number) {
    if (column === "hour") {
      setActiveHour((current) => (current + delta + 24) % 24);
    } else {
      setActiveMinute((current) => (current + delta + 60) % 60);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (!open) {
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "Enter" ||
        event.key === " "
      ) {
        event.preventDefault();
        openPanel();
      }
      return;
    }
    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        setColumn("hour");
        break;
      case "ArrowRight":
        event.preventDefault();
        setColumn("minute");
        break;
      case "ArrowUp":
        event.preventDefault();
        adjust(1);
        break;
      case "ArrowDown":
        event.preventDefault();
        adjust(-1);
        break;
      case "PageUp":
        event.preventDefault();
        adjust(5);
        break;
      case "PageDown":
        event.preventDefault();
        adjust(-5);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        if (column === "hour") setColumn("minute");
        else commit();
        break;
      case "Tab":
        setOpen(false);
        break;
      default:
        break;
    }
  }

  const activeId =
    column === "hour"
      ? `${panelId}-hour-${activeHour}`
      : `${panelId}-minute-${activeMinute}`;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        aria-activedescendant={open ? activeId : undefined}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openPanel())}
        onKeyDown={onKeyDown}
        className="flex h-10 items-center gap-2 rounded-m bg-surface-tertiary px-3 text-body text-ink-primary shadow-rim transition-colors duration-120 hover:bg-hover focus:shadow-focus focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
      >
        <ClockIcon size={14} className="shrink-0 text-ink-tertiary" />
        <span className="font-mono tabular-nums">{pad(hour)}:{pad(minute)}</span>
      </button>
      <FloatingLayer
        open={open}
        anchor={triggerRef.current}
        onClose={() => setOpen(false)}
        id={panelId}
        role="dialog"
        ariaLabel="选择时间"
        panelClassName="animate-pop rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle"
      >
        <div className="flex gap-1">
          <div className="flex flex-col">
            <span aria-hidden className="px-2 pb-1 pt-0.5 text-micro text-ink-tertiary">小时</span>
            <div role="listbox" aria-label="小时" className="h-48 w-14 overflow-y-auto">
              {HOURS.map((option) => {
                const isSelected = option === hour;
                const isActive = column === "hour" && option === activeHour;
                return (
                  <div
                    key={option}
                    id={`${panelId}-hour-${option}`}
                    role="option"
                    aria-selected={isSelected}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => {
                      setColumn("hour");
                      setActiveHour(option);
                    }}
                    onClick={() => {
                      setActiveHour(option);
                      setColumn("minute");
                    }}
                    className={`flex h-8 cursor-pointer items-center justify-center rounded-m font-mono text-small tabular-nums transition-colors duration-120 ${
                      isActive
                        ? "bg-hover text-ink-primary"
                        : isSelected
                          ? "text-brand-text"
                          : "text-ink-secondary"
                    }`}
                  >
                    {pad(option)}
                  </div>
                );
              })}
            </div>
          </div>
          <div className="flex flex-col">
            <span aria-hidden className="px-2 pb-1 pt-0.5 text-micro text-ink-tertiary">分钟</span>
            <div role="listbox" aria-label="分钟" className="h-48 w-14 overflow-y-auto">
              {MINUTES.map((option) => {
                const isSelected = option === minute;
                const isActive = column === "minute" && option === activeMinute;
                return (
                  <div
                    key={option}
                    id={`${panelId}-minute-${option}`}
                    role="option"
                    aria-selected={isSelected}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => {
                      setColumn("minute");
                      setActiveMinute(option);
                    }}
                    onClick={() => {
                      setActiveMinute(option);
                      onChange(`${pad(activeHour)}:${pad(option)}`);
                      setOpen(false);
                      triggerRef.current?.focus();
                    }}
                    className={`flex h-8 cursor-pointer items-center justify-center rounded-m font-mono text-small tabular-nums transition-colors duration-120 ${
                      isActive
                        ? "bg-hover text-ink-primary"
                        : isSelected
                          ? "text-brand-text"
                          : "text-ink-secondary"
                    }`}
                  >
                    {pad(option)}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </FloatingLayer>
    </>
  );
}
