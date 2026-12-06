import { CredentialDelegationStore, CredentialDelegationStoreError } from "../../lib/execution-credential-delegation/store"

async function main() {
  const [root, delegationId, delegationDigest, redemptionCapability, claimId, claimOwnerRef, claimedAt] = process.argv.slice(2)
  if (!root || !delegationId || !delegationDigest || !redemptionCapability || !claimId || !claimOwnerRef || !claimedAt) {
    process.stdout.write(JSON.stringify({ ok: false, code: "INVALID_ARGS" }) + "\n")
    process.exitCode = 2
    return
  }
  const store = new CredentialDelegationStore(root, { lockTimeoutMs: 5_000 })
  try {
    const record = await store.claim({
      delegationId,
      delegationDigest,
      redemptionCapability,
      expectedRevision: 0,
      claimId,
      claimOwnerRef,
      claimedAt,
    })
    process.stdout.write(JSON.stringify({ ok: true, claimId: record.lifecycle.claimId, revision: record.lifecycle.revision }) + "\n")
  } catch (error) {
    const code = error instanceof CredentialDelegationStoreError ? error.code : "UNKNOWN"
    process.stdout.write(JSON.stringify({ ok: false, code }) + "\n")
  }
}

void main()
