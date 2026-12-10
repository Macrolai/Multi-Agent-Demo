"use client";

import { useEffect, useState } from "react";

interface ToastItem {
  id: number;
  message: string;
}

export function showToast(message: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("atoms:toast", { detail: { message } }));
}

export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>([]);

  useEffect(() => {
    function onToast(event: Event) {
      const message = (event as CustomEvent<{ message: string }>).detail?.message;
      if (!message) return;
      const id = Date.now() + Math.random();
      setItems((current) => [...current, { id, message }]);
      window.setTimeout(() => {
        setItems((current) => current.filter((item) => item.id !== id));
      }, 3200);
    }
    window.addEventListener("atoms:toast", onToast);
    return () => window.removeEventListener("atoms:toast", onToast);
  }, []);

  if (items.length === 0) return null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-[70] flex flex-col items-center gap-2 px-4">
      {items.map((item) => (
        <div
          key={item.id}
          role="status"
          className="pointer-events-auto max-w-[min(420px,100%)] animate-toast rounded-m bg-ink-dark px-3.5 py-2 text-small text-ink-inverse shadow-float ring-1 ring-white/10"
        >
          {item.message}
        </div>
      ))}
    </div>
  );
}
