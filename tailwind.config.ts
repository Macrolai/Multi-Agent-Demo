import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        surface: {
          base: "var(--bg-base)",
          secondary: "var(--bg-secondary)",
          tertiary: "var(--bg-tertiary)",
          elevated: "var(--bg-elevated)",
        },
        hover: "var(--bg-hover)",
        active: "var(--bg-active)",
        ink: {
          primary: "var(--ink-primary)",
          secondary: "var(--ink-secondary)",
          tertiary: "var(--ink-tertiary)",
          inverse: "var(--ink-inverse)",
          dark: "var(--ink-dark)",
          darkest: "var(--ink-darkest)",
        },
        line: {
          subtle: "var(--border-subtle)",
          DEFAULT: "var(--border-default)",
          strong: "var(--border-strong)",
        },
        brand: {
          DEFAULT: "var(--brand)",
          hover: "var(--brand-hover)",
          text: "var(--brand-text)",
          tint8: "var(--brand-tint-8)",
          tint12: "var(--brand-tint-12)",
          tint30: "var(--brand-tint-30)",
        },
        danger: {
          DEFAULT: "var(--danger)",
          tint: "var(--danger-tint)",
        },
        success: "var(--success)",
        warn: "var(--warn)",
        role: {
          macro: "#425ce1",
          mark: "#8a5cf6",
          michael: "#0e8a8a",
          martin: "#c26a1f",
          max: "#2f7d4f",
        },
      },
      fontFamily: {
        sans: ["var(--font-plex-sans)", "ui-sans-serif", "system-ui", "-apple-system", "PingFang SC", "Microsoft YaHei", "sans-serif"],
        serif: ["var(--font-plex-serif)", "serif"],
        mono: ["var(--font-plex-mono)", "ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      fontSize: {
        display: ["40px", { lineHeight: "48px", fontWeight: "400" }],
        "display-s": ["32px", { lineHeight: "40px", fontWeight: "400" }],
        "display-xs": ["28px", { lineHeight: "36px", fontWeight: "400" }],
        h1: ["24px", { lineHeight: "32px", fontWeight: "500" }],
        h2: ["18px", { lineHeight: "26px", fontWeight: "500" }],
        h3: ["15px", { lineHeight: "24px", fontWeight: "500" }],
        body: ["14px", { lineHeight: "22px", fontWeight: "400" }],
        "body-strong": ["14px", { lineHeight: "22px", fontWeight: "500" }],
        small: ["13px", { lineHeight: "20px", fontWeight: "400" }],
        caption: ["12px", { lineHeight: "18px", fontWeight: "400" }],
        micro: ["11px", { lineHeight: "16px", fontWeight: "500", letterSpacing: "0.04em" }],
        code: ["13px", { lineHeight: "20px", fontWeight: "400" }],
      },
      borderRadius: {
        xs: "4px",
        s: "6px",
        m: "8px",
        l: "12px",
        xl: "16px",
      },
      boxShadow: {
        rim: "0 0 0 .5px rgba(12,12,12,.12)",
        card: "0 1px 2px rgba(21,21,21,.05), 0 2px 4px -2px rgba(12,12,12,.04)",
        pop: "0 4px 12px -2px rgba(12,12,12,.10), 0 2px 4px -2px rgba(12,12,12,.06)",
        float:
          "0 16px 40px -20px rgba(12,12,12,.28), 0 4px 12px -6px rgba(12,12,12,.10)",
        composer:
          "inset 0 .5px 0 rgba(255,255,255,.9), 0 .5px 0 rgba(12,12,12,.08), 0 1px 2px -1px rgba(12,12,12,.04)",
        selected: "inset 0 0 0 .5px #425ce1, 0 2px 2px -1px rgba(61,99,255,.08)",
        focus: "0 0 0 2px rgba(61,99,255,.30)",
        brand: "0 6px 16px -8px rgba(66,103,255,.55)",
      },
      transitionTimingFunction: {
        sidebar: "cubic-bezier(.01,.99,.49,1.01)",
        "sidebar-close": "cubic-bezier(.08,.57,.02,1)",
        drawer: "cubic-bezier(.2,.8,.2,1)",
        "out-quint": "cubic-bezier(.22,1,.36,1)",
        spring: "cubic-bezier(.34,1.4,.64,1)",
      },
      transitionDuration: {
        120: "120ms",
        140: "140ms",
        160: "160ms",
        180: "180ms",
        200: "200ms",
        240: "240ms",
        280: "280ms",
        320: "320ms",
      },
    },
  },
  plugins: [],
};

export default config;
