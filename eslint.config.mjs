// Next.js 16 的 eslint-config-next 已是原生 flat config，直接展开即可。
// 不要再用 @eslint/eslintrc 的 FlatCompat 包装——那会触发
// "Converting circular structure to JSON"（eslintrc 校验器对 plugin 对象做 JSON.stringify）。
import nextCoreWebVitals from "eslint-config-next/core-web-vitals"
import nextTypescript from "eslint-config-next/typescript"

const withReactHooksWarn = (configs) =>
  configs.map((c) => {
    if (c?.plugins?.["react-hooks"]) {
      return { ...c, rules: { ...(c.rules ?? {}), "react-hooks/set-state-in-effect": "warn" } }
    }
    return c
  })

const eslintConfig = [
  ...withReactHooksWarn(nextCoreWebVitals),
  ...withReactHooksWarn(nextTypescript),
  {
    ignores: [
      ".next/**",
      "node_modules/**",
      "archive/**",
      "artifacts/**",
      "data/**",
      "plugins/dcos/mcp-server/dist/**", // esbuild 产物包含第三方 SDK，不重复 lint
      ".edge-v3-verify/**", // Edge 扩展验证缓存，全是第三方 JS，不该纳入 lint
      ".review-acl-407b0-candidate/**",
      ".review-acl-407b0-parent/**",
    ],
  },
  {
    // CommonJS 脚本允许 require
    files: ["**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
]

export default eslintConfig
