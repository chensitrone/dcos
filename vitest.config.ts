import { defineConfig } from "vitest/config"

const windowsStableRunner = process.platform === "win32"
  ? {
      // This suite creates real temp directories, Git repositories, and O_EXCL locks.
      // Keep Windows file-level execution bounded without changing per-test timeouts.
      fileParallelism: false,
      maxWorkers: 1,
    }
  : {}

export default defineConfig({
  // Machine checks use their explicit environment, never the server's .env files.
  envDir: false,
  resolve: { tsconfigPaths: true },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    ...windowsStableRunner,
  },
})
