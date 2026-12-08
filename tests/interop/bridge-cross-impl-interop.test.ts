import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createHash, createHmac, randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const hereDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(hereDir, "../..")
const tsxCli = path.resolve(repoRoot, "node_modules/tsx/dist/cli.mjs")
const dcosPlaneScript = path.resolve(hereDir, "dcos-control-plane-cli.ts")
const pythonOpsRunnerRoot = path.resolve(
  repoRoot,
  "examples/external-governance-bridge/ops-runner-python",
)

function resolvePythonExecutable(): string {
  for (const candidate of ["python3", "python"]) {
    const check = spawnSync(candidate, ["--version"], { encoding: "utf8" })
    if (check.status === 0 && /Python 3\./i.test(`${check.stdout}${check.stderr}`)) {
      return candidate
    }
  }
  throw new Error("Python 3 runtime is required for cross-implementation interop tests")
}

function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex")
}

function canonicalizeJson(value: unknown): string {
  if (value === null) return "null"
  const t = typeof value
  if (t === "boolean" || t === "string" || t === "number") return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalizeJson(v))).join(",")}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`
}

function computeActionDigest(action: unknown): string {
  return `sha256:${sha256Hex(canonicalizeJson(action))}`
}

function signTargetToControl(params: {
  keyId: string
  secret: string
  method: string
  pathWithQuery: string
  rawBody: string
}): Record<string, string> {
  const ts = String(Date.now())
  const nonce = randomBytes(16).toString("hex")
  const canonical = [
    params.method.toUpperCase(),
    params.pathWithQuery,
    params.keyId,
    ts,
    nonce,
    sha256Hex(params.rawBody),
  ].join("\n")
  const sig = createHmac("sha256", params.secret).update(canonical, "utf8").digest("hex")
  return {
    "x-dcos-key-id": params.keyId,
    "x-dcos-timestamp": ts,
    "x-dcos-nonce": nonce,
    "x-dcos-signature": sig,
  }
}

interface SpawnedProcess<TReady> {
  child: ChildProcess
  ready: TReady
  stop(): Promise<void>
}

function spawnJsonReadyProcess<TReady>(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd: string; label: string },
): Promise<SpawnedProcess<TReady>> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdoutBuf = ""
    let stderrBuf = ""
    let settled = false

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        child.kill()
        reject(new Error(`${options.label} timed out starting. stderr=${stderrBuf}`))
      }
    }, 15_000)

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8")
    })

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8")
      const newlineIdx = stdoutBuf.indexOf("\n")
      if (!settled && newlineIdx !== -1) {
        const line = stdoutBuf.slice(0, newlineIdx).trim()
        try {
          const ready = JSON.parse(line) as TReady
          settled = true
          clearTimeout(timer)
          resolve({
            child,
            ready,
            async stop() {
              if (child.exitCode !== null) return
              await new Promise<void>((done) => {
                const forceTimer = setTimeout(() => {
                  child.kill("SIGKILL")
                  done()
                }, 3000)
                child.once("close", () => {
                  clearTimeout(forceTimer)
                  done()
                })
                child.stdin?.end()
                child.kill("SIGTERM")
              })
            },
          })
        } catch (err) {
          settled = true
          clearTimeout(timer)
          child.kill()
          reject(new Error(`${options.label} invalid ready JSON "${line}": ${(err as Error).message}`))
        }
      }
    })

    child.once("error", (err) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    })

    child.once("close", (code) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error(`${options.label} exited early (code=${code}). stderr=${stderrBuf}`))
      }
    })
  })
}

async function readSandboxServiceInfo(sandboxFilesDir: string) {
  const confPath = path.join(sandboxFilesDir, "service.conf")
  const statePath = path.join(sandboxFilesDir, "service-state.json")
  const [rawBytes, fileStat, rawState] = await Promise.all([
    readFile(confPath),
    stat(confPath),
    readFile(statePath, "utf8"),
  ])
  return {
    content: rawBytes.toString("utf8"),
    sha256: sha256Hex(rawBytes),
    mtimeMs: fileStat.mtimeMs,
    serviceState: JSON.parse(rawState) as {
      service_name: string
      status: string
      config_sha256: string
      reload_count: number
      config_version: number
    },
  }
}

async function waitForDcosProposalState(
  dcosBaseUrl: string,
  proposalId: string,
  expectedState: string,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await fetch(`${dcosBaseUrl}/api/v1/bridge/proposals/${encodeURIComponent(proposalId)}`)
    if (res.ok) {
      const body = (await res.json()) as { proposal: Record<string, unknown> }
      if (body.proposal.state === expectedState) {
        return body.proposal
      }
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error(`Timed out waiting for DCOS proposal ${proposalId} to reach ${expectedState}`)
}

describe("Bridge Cross-Implementation Interoperability (Real TS DCOS Control Plane <-> Real Python Ops Runner)", () => {
  const cleanups: Array<() => Promise<void>> = []
  const pythonBin = resolvePythonExecutable()

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  async function bootCrossLanguageStack(prefix: string) {
    const rootTmp = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(rootTmp, { recursive: true, force: true }))

    const dcosStateDir = path.join(rootTmp, "dcos-state")
    const pySandboxDir = path.join(rootTmp, "py-sandbox")
    const pyStateDir = path.join(rootTmp, "py-state")
    const blockFlagPath = path.join(rootTmp, "receipt-blocked.flag")
    await Promise.all([
      mkdir(dcosStateDir, { recursive: true }),
      mkdir(pySandboxDir, { recursive: true }),
      mkdir(pyStateDir, { recursive: true }),
    ])

    // Initialize Python Ops Runner sandbox target (service.conf + service-state.json)
    const initialConf = "worker_processes=2\n"
    await writeFile(path.join(pySandboxDir, "service.conf"), initialConf, "utf8")
    await writeFile(
      path.join(pySandboxDir, "service-state.json"),
      JSON.stringify(
        {
          service_name: "ops-service",
          status: "healthy",
          config_sha256: sha256Hex(initialConf),
          reload_count: 0,
          config_version: 1,
        },
        null,
        2,
      ),
      "utf8",
    )

    const c2tKey = { key_id: "kid_c2t_interop_v1", secret: `c2t-interop-${prefix}`, status: "active" }
    const t2cKey = { key_id: "kid_t2c_interop_v1", secret: `t2c-interop-${prefix}`, status: "active" }
    const humanSignoffToken = `human-signoff-secret-${prefix}`
    const genericWriteToken = `generic-write-secret-${prefix}`

    const dcosConfigPath = path.join(rootTmp, "dcos-config.json")
    await writeFile(
      dcosConfigPath,
      JSON.stringify({
        state_dir: dcosStateDir,
        control_to_target_keys: [c2tKey],
        target_to_control_keys: [t2cKey],
      }),
      "utf8",
    )

    const pyConfigPath = path.join(rootTmp, "py-config.json")
    await writeFile(
      pyConfigPath,
      JSON.stringify({
        system_id: "ops-runner-python",
        audience: "bridge://ops-runner-python",
        sandbox_dir: pySandboxDir,
        state_dir: pyStateDir,
        control_to_target_keys: [c2tKey],
        target_to_control_keys: [t2cKey],
        receipt_block_flag_path: blockFlagPath,
        receipt_max_retries: 2,
        receipt_base_delay_s: 0.015,
      }),
      "utf8",
    )

    // Process 1: Independent TS DCOS Control Plane process
    const dcosProc = await spawnJsonReadyProcess<{ ready: boolean; pid: number; base_url: string }>(
      process.execPath,
      [tsxCli, dcosPlaneScript, "--config", dcosConfigPath],
      {
        cwd: repoRoot,
        label: "TS-DCOS-Control-Plane",
        env: {
          ...process.env,
          NODE_OPTIONS: [process.env.NODE_OPTIONS, "--conditions=react-server"]
            .filter(Boolean)
            .join(" "),
          DCOS_HUMAN_SIGNOFF_TOKEN: humanSignoffToken,
          DCOS_WRITE_TOKEN: genericWriteToken,
        },
      },
    )
    cleanups.push(() => dcosProc.stop())

    // Process 2: Independent Python Ops Runner process
    const pyProc = await spawnJsonReadyProcess<{
      ready: boolean
      pid: number
      base_url: string
      release_url: string
      reconcile_base_url: string
    }>(pythonBin, ["-m", "ops_runner.cli", "--config", pyConfigPath], {
      cwd: pythonOpsRunnerRoot,
      label: "Python-Ops-Runner",
      env: {
        ...process.env,
        PYTHONPATH: pythonOpsRunnerRoot,
      },
    })
    cleanups.push(() => pyProc.stop())

    // Assert truly distinct OS processes
    expect(dcosProc.ready.pid).not.toBe(pyProc.ready.pid)

    return {
      dcosBaseUrl: dcosProc.ready.base_url,
      pyReleaseUrl: pyProc.ready.release_url,
      pyReconcileBaseUrl: pyProc.ready.reconcile_base_url,
      pySandboxDir,
      pyStateDir,
      blockFlagPath,
      t2cKey,
      humanSignoffToken,
      genericWriteToken,
    }
  }

  it("1. End-to-End Cross-Language Hold -> Isolated Human Sign-off -> Signed Release -> Python Execution & Receipt", async () => {
    const stack = await bootCrossLanguageStack("interop-e2e-")
    const before = await readSandboxServiceInfo(stack.pySandboxDir)

    const action = {
      type: "apply_config",
      path: "service.conf",
      content: "worker_processes=8\n",
    }
    const proposalBody = JSON.stringify({
      proposal_id: "prop_interop_e2e",
      system_id: "ops-runner-python",
      audience: "bridge://ops-runner-python",
      risk_level: "high",
      target_resource: "file:///sandbox/service.conf",
      action,
      action_digest: computeActionDigest(action),
      preconditions: [
        { type: "file_sha256", path: "service.conf", expected_sha256: before.sha256 },
        { type: "service_health", service_name: "ops-service", expected_status: "healthy" },
      ],
      delivery: {
        callback_url: stack.pyReleaseUrl,
        reconcile_base_url: stack.pyReconcileBaseUrl,
      },
    })

    // Step 1: Submit high-risk proposal to live TS DCOS Control Plane
    const propHeaders = signTargetToControl({
      keyId: stack.t2cKey.key_id,
      secret: stack.t2cKey.secret,
      method: "POST",
      pathWithQuery: "/api/v1/bridge/proposals",
      rawBody: proposalBody,
    })
    const propRes = await fetch(`${stack.dcosBaseUrl}/api/v1/bridge/proposals`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", ...propHeaders },
      body: proposalBody,
    })
    expect(propRes.status).toBe(200)
    const propData = (await propRes.json()) as { verdict: string; state: string; hold_id: string }
    expect(propData.verdict).toBe("HOLD")
    expect(propData.state).toBe("HELD")
    expect(propData.hold_id).toBeTruthy()

    // Step 2: Before sign-off, sandbox service.conf and reload_count MUST be untouched
    const whileHeld = await readSandboxServiceInfo(stack.pySandboxDir)
    expect(whileHeld.sha256).toBe(before.sha256)
    expect(whileHeld.serviceState.reload_count).toBe(0)

    // Step 3: Attempting sign-off with generic DCOS_WRITE_TOKEN is rejected (403)
    const wrongSignoffRes = await fetch(
      `${stack.dcosBaseUrl}/api/v1/bridge/holds/${encodeURIComponent(propData.hold_id)}/signoff`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-human-signoff-token": stack.genericWriteToken,
        },
        body: JSON.stringify({ action: "approve" }),
      },
    )
    expect(wrongSignoffRes.status).toBe(403)
    expect((await readSandboxServiceInfo(stack.pySandboxDir)).serviceState.reload_count).toBe(0)

    // Step 4: Sign off with isolated DCOS_HUMAN_SIGNOFF_TOKEN -> TS DCOS signs Release & dispatches to Python POST /release
    const signoffRes = await fetch(
      `${stack.dcosBaseUrl}/api/v1/bridge/holds/${encodeURIComponent(propData.hold_id)}/signoff`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-human-signoff-token": stack.humanSignoffToken,
        },
        body: JSON.stringify({ action: "approve" }),
      },
    )
    expect(signoffRes.status).toBe(200)
    const signoffData = (await signoffRes.json()) as {
      ok: boolean
      release_id: string
      adapter_http_status: number
      adapter_response: { accepted: boolean; state: string }
    }
    expect(signoffData.ok).toBe(true)
    expect(signoffData.adapter_http_status).toBe(202)
    expect(signoffData.adapter_response.accepted).toBe(true)
    expect(signoffData.adapter_response.state).toBe("RELEASED")

    // Step 5: Wait for Python Ops Runner to execute and POST signed EXECUTED receipt back to TS DCOS
    const converged = await waitForDcosProposalState(stack.dcosBaseUrl, "prop_interop_e2e", "EXECUTED")
    expect(converged.state).toBe("EXECUTED")
    expect((converged.receipt as { evidence: { reload_count: number } }).evidence.reload_count).toBe(1)

    // Step 6: Verify Python sandbox files and persisted releases.json
    const after = await readSandboxServiceInfo(stack.pySandboxDir)
    expect(after.content).toBe("worker_processes=8\n")
    expect(after.sha256).not.toBe(before.sha256)
    expect(after.serviceState.reload_count).toBe(1)
    expect(after.serviceState.config_version).toBe(2)

    const pyReleases = JSON.parse(
      await readFile(path.join(stack.pyStateDir, "releases.json"), "utf8"),
    ) as Record<string, { state: string }>
    expect(pyReleases[signoffData.release_id]?.state).toBe("EXECUTED")
  }, 25_000)

  it("2. Release Delivery Lost Response / Retry with New Nonce + Same release_id (Idempotent, reload_count === 1)", async () => {
    const stack = await bootCrossLanguageStack("interop-retry-")
    const before = await readSandboxServiceInfo(stack.pySandboxDir)

    const action = {
      type: "apply_config",
      path: "service.conf",
      content: "worker_processes=12\n",
    }
    const proposalBody = JSON.stringify({
      proposal_id: "prop_interop_retry",
      system_id: "ops-runner-python",
      audience: "bridge://ops-runner-python",
      risk_level: "high",
      target_resource: "file:///sandbox/service.conf",
      action,
      action_digest: computeActionDigest(action),
      preconditions: [{ type: "file_sha256", path: "service.conf", expected_sha256: before.sha256 }],
      delivery: {
        callback_url: stack.pyReleaseUrl,
        reconcile_base_url: stack.pyReconcileBaseUrl,
      },
    })

    const propHeaders = signTargetToControl({
      keyId: stack.t2cKey.key_id,
      secret: stack.t2cKey.secret,
      method: "POST",
      pathWithQuery: "/api/v1/bridge/proposals",
      rawBody: proposalBody,
    })
    const propRes = await fetch(`${stack.dcosBaseUrl}/api/v1/bridge/proposals`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", ...propHeaders },
      body: proposalBody,
    })
    const propData = (await propRes.json()) as { hold_id: string }

    // Approve & dispatch with simulated lost response on DCOS side
    const signoffRes = await fetch(
      `${stack.dcosBaseUrl}/api/v1/bridge/holds/${encodeURIComponent(propData.hold_id)}/signoff`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-human-signoff-token": stack.humanSignoffToken,
        },
        body: JSON.stringify({ action: "approve", simulateLostResponse: true }),
      },
    )
    expect(signoffRes.status).toBe(200)
    const firstDispatch = (await signoffRes.json()) as {
      release_id: string
      adapter_http_status: number
    }
    expect(firstDispatch.adapter_http_status).toBe(202)

    // Wait for Python side to finish its first (and only) execution and persist terminal EXECUTED receipt
    const waitDeadline = Date.now() + 4_000
    while (Date.now() < waitDeadline) {
      try {
        const pyRel = JSON.parse(
          await readFile(path.join(stack.pyStateDir, "releases.json"), "utf8"),
        ) as Record<string, { state?: string }>
        if (pyRel[firstDispatch.release_id]?.state === "EXECUTED") break
      } catch {
        // Still initializing
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    const afterFirst = await readSandboxServiceInfo(stack.pySandboxDir)
    expect(afterFirst.serviceState.reload_count).toBe(1)

    // DCOS retries the SAME release_id with a BRAND NEW Nonce
    const retryRes = await fetch(
      `${stack.dcosBaseUrl}/api/v1/bridge/proposals/prop_interop_retry/retry-release`,
      { method: "POST" },
    )
    expect(retryRes.status).toBe(200)
    const retryData = (await retryRes.json()) as {
      adapter_http_status: number
      adapter_response: {
        idempotent_replay: boolean
        state: string
        receipt: { release_id: string }
      }
    }
    expect(retryData.adapter_http_status).toBe(200)
    expect(retryData.adapter_response.idempotent_replay).toBe(true)
    expect(retryData.adapter_response.state).toBe("EXECUTED")
    expect(retryData.adapter_response.receipt.release_id).toBe(firstDispatch.release_id)

    // Assert Python reload_count is strictly 1, file hash & mtimeMs untouched, and 2 distinct nonces recorded
    const afterRetry = await readSandboxServiceInfo(stack.pySandboxDir)
    expect(afterRetry.serviceState.reload_count).toBe(1)
    expect(afterRetry.sha256).toBe(afterFirst.sha256)
    expect(afterRetry.mtimeMs).toBe(afterFirst.mtimeMs)

    const pyNonces = JSON.parse(
      await readFile(path.join(stack.pyStateDir, "nonces.json"), "utf8"),
    ) as Record<string, unknown>
    expect(Object.keys(pyNonces)).toHaveLength(2)
  }, 25_000)

  it("3. Receipt Return Network Outage -> RECEIPT_TIMEOUT / RECONCILIATION_REQUIRED -> Active Pull Converges to EXECUTED", async () => {
    const stack = await bootCrossLanguageStack("interop-recon-")
    const before = await readSandboxServiceInfo(stack.pySandboxDir)

    // Simulate outbound receipt network partition on Python Ops Runner
    await writeFile(stack.blockFlagPath, "blocked\n", "utf8")

    const action = {
      type: "apply_config",
      path: "service.conf",
      content: "worker_processes=16\n",
    }
    const proposalBody = JSON.stringify({
      proposal_id: "prop_interop_recon",
      system_id: "ops-runner-python",
      audience: "bridge://ops-runner-python",
      risk_level: "high",
      target_resource: "file:///sandbox/service.conf",
      action,
      action_digest: computeActionDigest(action),
      preconditions: [{ type: "file_sha256", path: "service.conf", expected_sha256: before.sha256 }],
      delivery: {
        callback_url: stack.pyReleaseUrl,
        reconcile_base_url: stack.pyReconcileBaseUrl,
      },
    })

    const propHeaders = signTargetToControl({
      keyId: stack.t2cKey.key_id,
      secret: stack.t2cKey.secret,
      method: "POST",
      pathWithQuery: "/api/v1/bridge/proposals",
      rawBody: proposalBody,
    })
    const propRes = await fetch(`${stack.dcosBaseUrl}/api/v1/bridge/proposals`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", ...propHeaders },
      body: proposalBody,
    })
    const propData = (await propRes.json()) as { hold_id: string }

    const signoffRes = await fetch(
      `${stack.dcosBaseUrl}/api/v1/bridge/holds/${encodeURIComponent(propData.hold_id)}/signoff`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-dcos-human-signoff-token": stack.humanSignoffToken,
        },
        body: JSON.stringify({ action: "approve" }),
      },
    )
    expect(signoffRes.status).toBe(200)
    const signoffData = (await signoffRes.json()) as {
      release_id: string
      adapter_http_status: number
    }
    expect(signoffData.adapter_http_status).toBe(202)

    // Wait for Python Ops Runner to complete local execution and persist terminal EXECUTED receipt while outbound receipt fails
    const waitDeadline = Date.now() + 4_000
    while (Date.now() < waitDeadline) {
      try {
        const pyRel = JSON.parse(
          await readFile(path.join(stack.pyStateDir, "releases.json"), "utf8"),
        ) as Record<string, { state?: string }>
        if (pyRel[signoffData.release_id]?.state === "EXECUTED") break
      } catch {
        // Still initializing
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    expect((await readSandboxServiceInfo(stack.pySandboxDir)).serviceState.reload_count).toBe(1)

    // DCOS marks RECEIPT_TIMEOUT -> RECONCILIATION_REQUIRED (MUST NOT enter EXEC_FAILED)
    const timeoutRes = await fetch(
      `${stack.dcosBaseUrl}/api/v1/bridge/proposals/prop_interop_recon/receipt-timeout`,
      { method: "POST" },
    )
    expect(timeoutRes.status).toBe(200)
    const timeoutData = (await timeoutRes.json()) as {
      proposal: { state: string; state_history: string[]; observation_history: string[] }
    }
    expect(timeoutData.proposal.state).toBe("RELEASED")
    expect(timeoutData.proposal.state_history).not.toContain("EXEC_FAILED")
    expect(timeoutData.proposal.observation_history).toEqual(
      expect.arrayContaining(["RECEIPT_PENDING", "RECEIPT_TIMEOUT", "RECONCILIATION_REQUIRED"]),
    )

    // Network recovers -> DCOS actively reconciles via GET /receipts/:releaseId from Python
    await unlink(stack.blockFlagPath)
    const reconRes = await fetch(
      `${stack.dcosBaseUrl}/api/v1/bridge/proposals/prop_interop_recon/reconcile`,
      { method: "POST" },
    )
    expect(reconRes.status).toBe(200)
    const reconData = (await reconRes.json()) as {
      adapter_http_status: number
      proposal: { state: string; state_history: string[]; observation_state: string }
    }
    expect(reconData.adapter_http_status).toBe(200)
    expect(reconData.proposal.state).toBe("EXECUTED")
    expect(reconData.proposal.observation_state).toBe("RECEIPT_RECEIVED")
    expect(reconData.proposal.state_history).not.toContain("EXEC_FAILED")

    // Zero duplicate side effects
    const after = await readSandboxServiceInfo(stack.pySandboxDir)
    expect(after.content).toBe("worker_processes=16\n")
    expect(after.serviceState.reload_count).toBe(1)
  }, 25_000)
})
