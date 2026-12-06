import { defineConfig } from "@playwright/test"

// DCOS-AUTH-UI-WRITE-VERIFY-1:确定性合成测试凭据(非真实 secret;与既有单测 OPERATOR_SECRET 同模式)。
// 必须确定性:webServer 进程与 worker 进程各自加载本配置,若用 randomBytes 会得到不同 token 导致鉴权互斥。
export const E2E_WRITE_TOKEN = "e2e-synthetic-write-token-7f3c9a1b"
export const E2E_API_KEY = "e2e-synthetic-api-key-5d2e8b4f"
export const E2E_BASE_URL = "http://localhost:3100"

export default defineConfig({
  testDir: "./tests",
  testMatch: ["auth-ui-write.e2e.ts", "human-intent-recovery.e2e.ts"],
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  use: {
    baseURL: E2E_BASE_URL,
    trace: "off",
    screenshot: "off",
    video: "off",
  },
  webServer: {
    command: "npx next dev --webpack -p 3100",
    url: E2E_BASE_URL,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PORT: "3100",
      DCOS_WRITE_TOKEN: E2E_WRITE_TOKEN,
      DCOS_API_KEY: E2E_API_KEY,
      // 业务写闸门始终关闭，即使宿主进程继承了实验开关。
      DCOS_ALLOW_JSON_WRITE: "false",
    },
  },
})
