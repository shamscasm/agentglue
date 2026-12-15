import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const mockTarget = process.env.MOCK_PROXY_TARGET ?? "http://localhost:8788";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: mockTarget,
        changeOrigin: true,
        ws: true,
      },
      "/w": {
        target: mockTarget,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
