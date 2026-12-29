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
        changeOrigin: false,
        ws: true,
      },
      "/w": {
        target: mockTarget,
        changeOrigin: false,
        bypass(req) {
          // /w/:wid is the SPA workspace route in v2; only worker-owned
          // artifacts such as teamplay markdown proxy through.
          if (!req.url?.endsWith(".md")) return req.url;
        },
      },
      "/auth": {
        target: mockTarget,
        changeOrigin: false,
      },
      "/mcp": {
        target: mockTarget,
        changeOrigin: false,
      },
      "/oauth": {
        target: mockTarget,
        changeOrigin: false,
      },
      "/agent": {
        target: mockTarget,
        changeOrigin: false,
        ws: true,
      },
      "/crew": {
        target: mockTarget,
        changeOrigin: false,
        ws: true,
      },
      "/feed": {
        target: mockTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
