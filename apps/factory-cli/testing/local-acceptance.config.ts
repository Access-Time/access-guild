import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["testing/local-acceptance.acceptance.ts"],
    fileParallelism: false,
  },
});
