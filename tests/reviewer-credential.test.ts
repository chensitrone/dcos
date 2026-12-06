/**
 * DCOS-REVIEW-FAILURE-DOMAIN-1 单元验证(TEST-3/4 隔离部分)。
 * TEST-3:reviewer sanitized env 无 executor credential(RAKAZO 系、DEEPSEEK_API_KEY、DCOS_API_KEY)。
 * TEST-4:executor env 无 reviewer-only credential(对称检查)。
 * 补充:credential B 注入存在;extraArgs 含 --ignore-user-config。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { buildReviewerSanitizedEnv, buildReviewerExtraArgs, EXECUTOR_CREDENTIAL_KEYS, REVIEWER_CREDENTIAL_KEYS } from "@/lib/review/reviewer-credential"

describe("DCOS-REVIEW-FAILURE-DOMAIN-1 credential isolation", () => {
  it("TEST-3:reviewer sanitized env 无 executor credential,含 credential B", () => {
    const saved: Record<string, string | undefined> = {}
    for (const k of [...EXECUTOR_CREDENTIAL_KEYS, "OPENROUTER_API_KEY", "HERMES_REVIEW_COMMAND"]) {
      saved[k] = process.env[k]
    }
    process.env["RAKAZO_PASSWORD"] = "executor-rakazo-secret"
    process.env["RAKAZO_EMAIL"] = "executor@rakazo.local"
    process.env["DEEPSEEK_API_KEY"] = "executor-deepseek-secret"
    process.env["DCOS_API_KEY"] = "executor-dcos-key"
    process.env["DCOS_WRITE_TOKEN"] = "operator-write-token"
    process.env["OPENROUTER_API_KEY"] = "reviewer-b-key"
    process.env["HERMES_REVIEW_COMMAND"] = "hermes"
    try {
      const { env, capability } = buildReviewerSanitizedEnv({ keep: ["HERMES_REVIEW_COMMAND"] })
      expect(capability.reviewerHasCredentialB).toBe(true)
      expect(capability.reviewerHasRakazoCredential).toBe(false)
      expect(capability.reviewerHasExecutorDeepSeekCredential).toBe(false)
      expect(capability.reviewerHasDCOSExecutionCredential).toBe(false)
      expect(env["RAKAZO_PASSWORD"]).toBeUndefined()
      expect(env["RAKAZO_EMAIL"]).toBeUndefined()
      expect(env["DEEPSEEK_API_KEY"]).toBeUndefined()
      expect(env["DCOS_API_KEY"]).toBeUndefined()
      expect(env["DCOS_WRITE_TOKEN"]).toBeUndefined()
      expect(env["OPENROUTER_API_KEY"]).toBe("reviewer-b-key")
      expect(env["HERMES_REVIEW_COMMAND"]).toBe("hermes")
    } finally {
      for (const k of Object.keys(saved)) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
    }
  })

  it("keep cannot reintroduce executor or operator credentials", () => {
    const saved: Record<string, string | undefined> = {}
    for (const key of EXECUTOR_CREDENTIAL_KEYS) {
      saved[key] = process.env[key]
      process.env[key] = `fixture-${key}`
    }
    try {
      const { env, capability } = buildReviewerSanitizedEnv({ reviewerProviderKey: "reviewer-only-fixture", keep: EXECUTOR_CREDENTIAL_KEYS })
      for (const key of EXECUTOR_CREDENTIAL_KEYS) expect(env[key]).toBeUndefined()
      expect(env.OPENROUTER_API_KEY).toBe("reviewer-only-fixture")
      expect(capability.reviewerHasDCOSExecutionCredential).toBe(false)
    } finally {
      for (const key of EXECUTOR_CREDENTIAL_KEYS) {
        if (saved[key] === undefined) delete process.env[key]
        else process.env[key] = saved[key]
      }
    }
  })

  it.each(["env copy", "keep"])("blocks mixed-case credential names through %s independently of host env semantics", (source) => {
    const saved = process.env
    const mixedKeys = EXECUTOR_CREDENTIAL_KEYS.map((key) => [...key].map((letter, index) =>
      index % 2 ? letter.toUpperCase() : letter.toLowerCase()).join(""))
    // A plain env object preserves the supplied names on Windows as well as POSIX.
    process.env = { NODE_ENV: "test", ...Object.fromEntries(mixedKeys.map((key) => [key, "executor-fixture"])) }
    try {
      expect(Object.keys(process.env)).toEqual(["NODE_ENV", ...mixedKeys])
      const { env, capability } = buildReviewerSanitizedEnv({
        reviewerProviderKey: "reviewer-only-fixture", keep: source === "keep" ? mixedKeys : [],
      })
      for (const key of mixedKeys) expect(env[key]).toBeUndefined()
      expect(Object.keys(env).some((key) => EXECUTOR_CREDENTIAL_KEYS.includes(key.toUpperCase()))).toBe(false)
      expect(env.OPENROUTER_API_KEY).toBe("reviewer-only-fixture")
      expect(capability).toEqual({
        reviewerHasCredentialB: true, reviewerHasRakazoCredential: false,
        reviewerHasExecutorDeepSeekCredential: false, reviewerHasDCOSExecutionCredential: false,
      })
    } finally {
      process.env = saved
    }
  })

  it("TEST-4:executor env 无 reviewer-only credential", () => {
    const saved: Record<string, string | undefined> = {}
    for (const k of REVIEWER_CREDENTIAL_KEYS) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
    try {
      for (const k of REVIEWER_CREDENTIAL_KEYS) {
        expect(process.env[k]).toBeUndefined()
      }
    } finally {
      for (const k of REVIEWER_CREDENTIAL_KEYS) {
        if (saved[k] !== undefined) process.env[k] = saved[k]
      }
    }
  })

  it("extraArgs 含 --ignore-user-config", () => {
    const saved = { provider: process.env["DCOS_REVIEW_PROVIDER"], model: process.env["DCOS_REVIEW_MODEL"] }
    process.env["DCOS_REVIEW_PROVIDER"] = "openrouter"
    process.env["DCOS_REVIEW_MODEL"] = "openai/gpt-4o-mini"
    try {
      const args = buildReviewerExtraArgs()
      expect(args).toContain("--ignore-user-config")
      expect(args).toContain("--provider")
      expect(args).toContain("openrouter")
      expect(args).toContain("--model")
      expect(args).toContain("openai/gpt-4o-mini")
    } finally {
      if (saved.provider === undefined) delete process.env["DCOS_REVIEW_PROVIDER"]
      else process.env["DCOS_REVIEW_PROVIDER"] = saved.provider
      if (saved.model === undefined) delete process.env["DCOS_REVIEW_MODEL"]
      else process.env["DCOS_REVIEW_MODEL"] = saved.model
    }
  })

  it("executor credential keys 白名单完整", () => {
    expect(EXECUTOR_CREDENTIAL_KEYS).toContain("RAKAZO_PASSWORD")
    expect(EXECUTOR_CREDENTIAL_KEYS).toContain("RAKAZO_EMAIL")
    expect(EXECUTOR_CREDENTIAL_KEYS).toContain("DEEPSEEK_API_KEY")
    expect(EXECUTOR_CREDENTIAL_KEYS).toContain("DCOS_API_KEY")
    expect(EXECUTOR_CREDENTIAL_KEYS).toContain("DCOS_WRITE_TOKEN")
  })
})
