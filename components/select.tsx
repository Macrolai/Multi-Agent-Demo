"use client";

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { FloatingLayer } from "@/components/floating-layer";
import { ChevronDownIcon } from "@/components/icons";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  id?: string;
  ariaLabel?: string;
  disabled?: boolean;
  placeholder?: string;
  className?: string;
}

/**
 * Accessible listbox select sharing the floating-layer positioning used by the
 * other overlays. Focus stays on the trigger and the active option is exposed
 * through aria-activedescendant, so the control works inside modal focus traps.
 */
export function Select({
  value,
  options,
  onChange,
  id,
  ariaLabel,
  disabled = false,
  placeholder = "请选择",
  className = "",
}: SelectProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : null;

  function firstEnabled(from: number, direction: 1 | -1): number {
    if (options.length === 0) return -1;
    let index = from;
    for (let step = 0; step < options.length; step += 1) {
      if (!options[index]?.disabled) return index;
      index = (index + direction + options.length) % options.length;
    }
    return -1;
  }

  function openList() {
    if (disabled) return;
    const start = selectedIndex >= 0 ? selectedIndex : firstEnabled(0, 1);
    setActiveIndex(start);
    setOpen(true);
  }

  function choose(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function move(delta: 1 | -1) {
    const next = firstEnabled((activeIndex + delta + options.length) % options.length, delta);
    if (next >= 0) setActiveIndex(next);
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openList();
      }
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(-1);
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(firstEnabled(0, 1));
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(firstEnabled(options.length - 1, -1));
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        choose(activeIndex);
        break;
      case "Tab":
        setOpen(false);
        break;
      default:
        break;
    }
  }

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        aria-activedescendant={open && activeIndex >= 0 ? `${listId}-option-${activeIndex}` : undefined}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onKeyDown}
        className={`flex h-10 min-w-0 items-center justify-between gap-2 rounded-m bg-surface-tertiary px-3 text-left text-body text-ink-primary shadow-rim transition-colors duration-120 hover:bg-hover focus:shadow-focus focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      >
        <span className={`truncate ${selected ? "" : "text-ink-tertiary"}`}>
          {selected ? selected.label : placeholder}
        </span>
        <ChevronDownIcon
          size={12}
          className={`shrink-0 text-ink-tertiary transition-transform duration-200 ease-out-quint ${open ? "rotate-180" : ""}`}
        />
      </button>
      <FloatingLayer
        open={open}
        anchor={triggerRef.current}
        onClose={() => setOpen(false)}
        matchAnchorWidth
        align="start"
        role="listbox"
        id={listId}
        ariaLabel={ariaLabel}
        panelClassName="animate-pop max-h-64 overflow-y-auto rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle"
      >
        {options.map((option, index) => {
          const active = index === activeIndex;
          const isSelected = option.value === value;
          return (
            <div
              key={option.value || "__empty"}
              id={`${listId}-option-${index}`}
              role="option"
              aria-selected={isSelected}
              aria-disabled={option.disabled || undefined}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => {
                if (!option.disabled) setActiveIndex(index);
              }}
              onClick={() => choose(index)}
              className={`flex h-8 cursor-pointer items-center justify-between rounded-m px-2.5 text-small transition-colors duration-120 ${
                option.disabled
                  ? "cursor-not-allowed text-ink-tertiary opacity-50"
                  : active
                    ? "bg-hover text-ink-primary"
                    : "text-ink-primary"
              }`}
            >
              <span className="truncate">{option.label}</span>
              {isSelected ? (
                <span aria-hidden className="ml-2 h-1.5 w-1.5 shrink-0 rounded-full bg-brand" />
              ) : null}
            </div>
          );
        })}
      </FloatingLayer>
    </>
  );
}
