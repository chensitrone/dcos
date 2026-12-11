import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  isAgentIdentityRevoked,
  issueAgentIdentityToken,
  resolveStrictIdentityPolicy,
  RevocationStoreError,
  verifyAgentIdentityToken,
} from "@/lib/mcp-bridge/identity"

describe("lib/mcp-bridge/identity production fail-closed & corrupt revocation store", () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.unstubAllEnvs()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it("forces strict verified identity when NODE_ENV=production even if downgrade env flags are set", () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("DCOS_REQUIRE_VERIFIED_IDENTITY", "false")
    vi.stubEnv("DCOS_ALLOW_INSECURE_LEGACY_IDENTITY", "true")
    vi.stubEnv("DCOS_IDENTITY_SIGNING_SECRET", "")

    const policy = resolveStrictIdentityPolicy({
      requireVerifiedIdentity: false,
      allowInsecureLegacyIdentity: true,
    })
    expect(policy.strict).toBe(true)
    expect(policy.forcedByProduction).toBe(true)
    expect(policy.downgradeIgnored).toBe(true)
    expect(policy.signingSecretConfigured).toBe(false)
  })

  it("fails closed with IDENTITY_CONFIG_MISSING when strict mode lacks signing secret", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const result = await verifyAgentIdentityToken("dcos_id_v1.fake.sig", {
      signingSecret: "",
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reasonCode).toBe("IDENTITY_CONFIG_MISSING")
    }
  })

  it("fails closed with REVOCATION_STORE_UNAVAILABLE when identity-revocations.json is corrupted", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dcos-corrupt-rev-"))
    tempDirs.push(dir)
    const revocationsPath = path.join(dir, "identity-revocations.json")
    const secret = "prod-signing-secret-123456"
    const issued = issueAgentIdentityToken(
      { actorId: "worker-1", role: "executor", instanceId: "inst-1" },
      secret,
    )

    // Case 1: Malformed JSON
    writeFileSync(revocationsPath, "{corrupted-json", "utf8")
    await expect(
      isAgentIdentityRevoked(issued.claims, { revocationsPath }),
    ).rejects.toBeInstanceOf(RevocationStoreError)

    const verifyMalformed = await verifyAgentIdentityToken(issued.token, {
      signingSecret: secret,
      revocationsPath,
    })
    expect(verifyMalformed.ok).toBe(false)
    if (!verifyMalformed.ok) {
      expect(verifyMalformed.reasonCode).toBe("REVOCATION_STORE_UNAVAILABLE")
    }

    // Case 2: Valid JSON but invalid schema (array instead of object)
    writeFileSync(revocationsPath, "[]", "utf8")
    const verifyBadSchema = await verifyAgentIdentityToken(issued.token, {
      signingSecret: secret,
      revocationsPath,
    })
    expect(verifyBadSchema.ok).toBe(false)
    if (!verifyBadSchema.ok) {
      expect(verifyBadSchema.reasonCode).toBe("REVOCATION_STORE_UNAVAILABLE")
    }
  })
})
