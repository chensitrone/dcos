/**
 * DCOS-REVIEW-FAILURE-DOMAIN-1:reviewer credential isolation。
 *
 * 目标:Reviewer(Hermes)进程使用 credential B(独立注入),且看不到 Executor 的 credential:
 *   - 不继承 RAKAZO_*(executor rakazo 域)
 *   - 不继承 DEEPSEEK_API_KEY(executor deepseek 域)
 *   - 不继承 DCOS_API_KEY(executor 执行域)
 *   - 不继承共享 ~/.hermes config 的 key(通过 --ignore-user-config)
 *   - 注入 reviewer-only provider key(credential B,本方案复用 openrouter key 的受控副本)
 *
 * 诚实标注:本方案是 process-level credential separation
 * (executor 进程无 B;reviewer 进程无 A;物理 key 是受控副本,非两把不同钥匙)。
 */
import "server-only"

/** executor credential 变量白名单:reviewer 进程必须剔除。 */
export const EXECUTOR_CREDENTIAL_KEYS: readonly string[] = [
  "RAKAZO_PASSWORD",
  "RAKAZO_EMAIL",
  "RAKAZO_BASE_URL",
  "RAKAZO_BOT_ID",
  "RAKAZO_SUPERVISOR_TOKEN",
  "DEEPSEEK_API_KEY",
  "DCOS_API_KEY",
  "DCOS_WRITE_TOKEN",
]

/** reviewer-only 注入变量。 */
export const REVIEWER_CREDENTIAL_KEYS: readonly string[] = [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
]

/**
 * 构造 reviewer sanitized env:
 *   1. 从 process.env 拷贝(不含 executor credential keys);
 *   2. 注入 reviewer-only credential B(来源 env 参数,如 DCOS_REVIEW_API_KEY 或复用 openrouter);
 *   3. 返回隔离后的 env + 自检证据(不打印 key 本身)。
 */
export function buildReviewerSanitizedEnv(input: {
  reviewerProviderKey?: string
  /** 额外保留的环境变量(如 HERMES_REVIEW_COMMAND 本身)。 */
  keep?: readonly string[]
} = {}): {
  env: Record<string, string | undefined>
  capability: {
    reviewerHasCredentialB: boolean
    reviewerHasRakazoCredential: boolean
    reviewerHasExecutorDeepSeekCredential: boolean
    reviewerHasDCOSExecutionCredential: boolean
  }
} {
  const env: Record<string, string | undefined> = {}
  for (const key of Object.keys(process.env)) {
    if (EXECUTOR_CREDENTIAL_KEYS.includes(key.toUpperCase())) continue
    env[key] = process.env[key]
  }
  // 注入 credential B
  const providerKey = input.reviewerProviderKey ?? process.env.DCOS_REVIEW_API_KEY ?? process.env.OPENROUTER_API_KEY
  if (providerKey) {
    env["OPENROUTER_API_KEY"] = providerKey
  }
  // keep 指定的额外变量
  for (const key of input.keep ?? []) {
    if (EXECUTOR_CREDENTIAL_KEYS.includes(key.toUpperCase())) continue
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const capability = {
    reviewerHasCredentialB: Boolean(env["OPENROUTER_API_KEY"]),
    reviewerHasRakazoCredential: Boolean(env["RAKAZO_PASSWORD"] || env["RAKAZO_EMAIL"]),
    reviewerHasExecutorDeepSeekCredential: Boolean(env["DEEPSEEK_API_KEY"]),
    reviewerHasDCOSExecutionCredential: Boolean(env["DCOS_API_KEY"] || env["DCOS_WRITE_TOKEN"]),
  }
  return { env, capability }
}

/** reviewer 独立参数(--ignore-user-config + provider B + model B)。 */
export function buildReviewerExtraArgs(input: {
  provider?: string
  model?: string
} = {}): string[] {
  const args: string[] = ["--ignore-user-config"]
  const provider = input.provider ?? process.env.DCOS_REVIEW_PROVIDER
  const model = input.model ?? process.env.DCOS_REVIEW_MODEL
  if (provider) args.push("--provider", provider)
  if (model) args.push("--model", model)
  return args
}

