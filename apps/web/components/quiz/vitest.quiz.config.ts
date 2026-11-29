import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const webRoot = path.resolve(__dirname, "../..");

export default defineConfig({
  root: webRoot,
  plugins: [react()],
  resolve: {
    alias: {
      "@": webRoot,
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./tests/setup.ts"],
    include: [
      "components/hud/*.test.{ts,tsx}",
      "components/quiz/*.test.{ts,tsx}",
    ],
  },
});
