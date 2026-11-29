import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        fg: {
          paper: "rgb(var(--fg-paper-rgb) / <alpha-value>)",
          sheet: "rgb(var(--fg-sheet-rgb) / <alpha-value>)",
          ink: "rgb(var(--fg-ink-rgb) / <alpha-value>)",
          muted: "rgb(var(--fg-muted-rgb) / <alpha-value>)",
          forest: "rgb(var(--fg-forest-rgb) / <alpha-value>)",
          ochre: "rgb(var(--fg-ochre-rgb) / <alpha-value>)",
          russet: "rgb(var(--fg-russet-rgb) / <alpha-value>)",
          line: "rgb(var(--fg-line-rgb) / <alpha-value>)",
          focus: "var(--fg-focus)",
        },
        stage: {
          void: "rgb(var(--stage-void-rgb) / <alpha-value>)",
          bg: "rgb(var(--stage-bg-rgb) / <alpha-value>)",
          glow: "rgb(var(--stage-glow-rgb) / <alpha-value>)",
          panel: "rgb(var(--stage-panel-rgb) / <alpha-value>)",
          raised: "rgb(var(--stage-panel-raised-rgb) / <alpha-value>)",
          line: "rgb(var(--stage-line-rgb) / <alpha-value>)",
          paper: "rgb(var(--stage-paper-rgb) / <alpha-value>)",
        },
        ink: {
          DEFAULT: "rgb(var(--ink-rgb) / <alpha-value>)",
          muted: "rgb(var(--ink-muted-rgb) / <alpha-value>)",
          dim: "rgb(var(--ink-dim-rgb) / <alpha-value>)",
          paper: "rgb(var(--ink-paper-rgb) / <alpha-value>)",
        },
        hud: {
          gold: "rgb(var(--hud-gold-rgb) / <alpha-value>)",
          "gold-deep": "rgb(var(--hud-gold-deep-rgb) / <alpha-value>)",
          ember: "rgb(var(--hud-ember-rgb) / <alpha-value>)",
          mint: "rgb(var(--hud-mint-rgb) / <alpha-value>)",
          coral: "rgb(var(--hud-coral-rgb) / <alpha-value>)",
        },
      },
      fontFamily: {
        heading: ["var(--fg-heading)", "Georgia", "Times New Roman", "serif"],
        body: ["var(--fg-body)", "system-ui", "sans-serif"],
        label: ["var(--fg-label)", "ui-monospace", "monospace"],
        display: ["var(--font-display)", "system-ui", "sans-serif"],
        sans: ["var(--font-sans)", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "monospace"],
      },
      maxWidth: {
        "fg-page": "var(--fg-page-max)",
      },
      borderRadius: {
        "fg-sheet": "var(--fg-sheet-radius)",
        "fg-control": "var(--fg-control-radius)",
      },
      minHeight: {
        "fg-target": "var(--fg-target)",
      },
      boxShadow: {
        "fg-plate": "4px 6px 0 rgba(36, 86, 66, 0.08)",
        "fg-sheet": "0 2px 0 rgba(35, 54, 45, 0.06)",
        stage:
          "0 0 0 1px rgba(0, 0, 0, 0.5), 0 40px 90px -30px #000000, 0 0 140px -50px rgba(255, 207, 34, 0.28)",
        arcade:
          "0 3px 0 0 var(--hud-gold-deep), 0 12px 28px -10px rgba(255, 207, 34, 0.45)",
        "arcade-dark":
          "0 3px 0 0 #070706, inset 0 1px 0 0 rgba(255, 255, 255, 0.06)",
        hud: "0 14px 40px -12px rgba(0, 0, 0, 0.78), 0 0 0 1px var(--stage-line)",
      },
      keyframes: {
        "pulse-block": {
          "0%, 100%": { opacity: "0.45", transform: "scaleY(0.92)" },
          "50%": { opacity: "1", transform: "scaleY(1)" },
        },
        "ring-ping": {
          "0%": { transform: "scale(0.65)", opacity: "0.95" },
          "100%": { transform: "scale(2.3)", opacity: "0" },
        },
      },
      animation: {
        "pulse-block": "pulse-block 1.2s ease-in-out infinite",
        "ring-ping": "ring-ping 1.4s ease-out infinite",
      },
    },
  },
  plugins: [],
};

export default config;
