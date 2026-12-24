import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // only workspaces with vitest tests belong here. the bridge uses the
    // dependency-free node:test runner on purpose; its tests run through
    // `npm test -w @agentglue/bridge`, not vitest.
    projects: ["packages/shared", "apps/hub"],
  },
});
