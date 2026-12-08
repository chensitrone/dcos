import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const adapterRoot = fileURLToPath(new URL(".", import.meta.url))

export default defineConfig({
  root: adapterRoot,
  envDir: false,
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
})
