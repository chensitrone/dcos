import { describe, expect, it } from "vitest"
import { canonicalAuthorityPayload, canonicalStringify } from "@/lib/authority/canonical"
import { authorityDigest } from "@/lib/authority/digest"
import { transitionGrantLifecycle } from "@/lib/authority/grant"
import { makeAuthority, makeGrant, makeLifecycle, scopesFor, T1, T2, cpath } from "./helpers/authority-fixtures"
import type { AuthorityCapability, WorkspaceGrantAuthority } from "@/lib/authority/types"

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 9 canonical serialization (hardened)", () => {
  it("TEST-SER-1:通用数组保留顺序 —— [a,b] 与 [b,a] canonical 不同", () => {
    expect(canonicalStringify(["a", "b"])).not.toBe(canonicalStringify(["b", "a"]))
  })

  it("TEST-SER-2:嵌套有序数组保留顺序(如 policyChain 优先级)", () => {
    const chain = (order: string[]) => canonicalStringify({ policy: { chain: order } })
    expect(chain(["org", "repo", "exception"])).not.toBe(chain(["exception", "repo", "org"]))
  })

  it("TEST-SER-3:对象 key 排序 + undefined 省略 + null 保留(插入顺序无关)", () => {
    const a = { b: "x", a: [2, 1], c: { z: 1, y: 2 }, d: null }
    const b = { d: null, c: { y: 2, z: 1 }, a: [2, 1], b: "x" }
    expect(canonicalStringify(a)).toBe(canonicalStringify(b))
    expect(canonicalStringify({ a: "x", gone: undefined, kept: null })).toBe(canonicalStringify({ a: "x", kept: null }))
  })

  it("TEST-SER-4:payload 序列化确定可重复;通用数组顺序在 serializer 层敏感(domain 层负责 set 归一化)", () => {
    const payload = makeAuthority()
    expect(canonicalAuthorityPayload(payload)).toBe(canonicalAuthorityPayload(payload))
    const reversedCaps = { ...payload, capabilities: [...payload.capabilities].reverse() }
    expect(canonicalAuthorityPayload(reversedCaps)).not.toBe(canonicalAuthorityPayload(payload))
  })
})

describe("DCOS-AUTHORITY-PRIMITIVES-1 — TASK 10 authority digest (hardened)", () => {
  it("TEST-DIGEST-1:相同 semantic authority + 不同 grantId/requestKey → 相同 authorityDigest,但 grantId 不同", () => {
    const a = makeGrant({ grantId: "grant-a", requestKey: "key-a" })
    const b = makeGrant({ grantId: "grant-b", requestKey: "key-b" })
    expect(a.authorityDigest).toBe(b.authorityDigest)
    expect(a.grantId).not.toBe(b.grantId)
    expect(a.authorityDigest).toMatch(/^[0-9a-f]{64}$/)
  })

  it("TEST-DIGEST-2:authorityDigest equality 不能推断 grant instance identity", () => {
    const a = makeGrant({ grantId: "grant-a" })
    const b = makeGrant({ grantId: "grant-b" })
    expect(a.authorityDigest).toBe(b.authorityDigest)
    expect(a.grantId).not.toBe(b.grantId)
    // 唯一 grant instance identity = grantId;execution binding 必须同时绑定 grantId + authorityDigest
    expect(a.grantId).toBe("grant-a")
    expect(b.grantId).toBe("grant-b")
  })

  it("TEST-DIGEST-3:任何 authority 字段变化 → authorityDigest 变化", () => {
    const base = makeAuthority()
    const variants: Array<[string, WorkspaceGrantAuthority]> = [
      ["principal", { ...base, principal: { ...base.principal, principalId: "principal-2" } }],
      ["actorId", { ...base, actorId: "actor-2" }],
      ["repository", { ...base, repository: { ...base.repository, repositoryId: "repo-2" } }],
      ["worktree", { ...base, worktree: { ...base.worktree, worktreeId: "worktree-2", repositoryId: "repo-2" } }],
      ["capability", { ...base, capabilities: ["filesystem.read"] }],
      ["scope", { ...base, scopes: [{ kind: "file", path: cpath("docs/b.ts") }] }],
      ["scope-raw", { ...base, scopes: scopesFor("lib/other/**") }],
      ["issuedAt", { ...base, issuedAt: T1, expiresAt: T2 }],
      ["expiresAt", { ...base, expiresAt: T2 }],
      ["policyProvenance", { ...base, policyProvenance: "DCOS-POLICY-OTHER" }],
    ]
    for (const [name, variant] of variants) {
      expect(authorityDigest(variant), name).not.toBe(authorityDigest(base))
    }
  })

  it("TEST-DIGEST-4:capability set 顺序无关(domain canonicalization → 同 authorityDigest)", () => {
    const a = makeGrant({ authority: makeAuthority({ capabilities: ["filesystem.read", "filesystem.write"] as AuthorityCapability[] }) })
    const b = makeGrant({ authority: makeAuthority({ capabilities: ["filesystem.write", "filesystem.read"] as AuthorityCapability[] }) })
    expect(a.authorityDigest).toBe(b.authorityDigest)
  })

  it("TEST-DIGEST-5:scope set 顺序无关(domain canonicalization → 同 authorityDigest)", () => {
    const a = makeGrant({ authority: makeAuthority({ scopes: scopesFor("docs/a.ts", "docs/**") }) })
    const b = makeGrant({ authority: makeAuthority({ scopes: scopesFor("docs/**", "docs/a.ts") }) })
    expect(a.authorityDigest).toBe(b.authorityDigest)
  })

  it("TEST-DIGEST-6:lifecycle 变化(active→revoked / active→superseded)不改 authorityDigest", () => {
    const grant = makeGrant()
    const before = grant.authorityDigest
    transitionGrantLifecycle(makeLifecycle(grant.grantId), { type: "revoke", at: T1, revokedBy: "operator-1" })
    transitionGrantLifecycle(makeLifecycle(grant.grantId), { type: "supersede", at: T1, supersededByGrantId: "grant-2" })
    expect(grant.authorityDigest).toBe(before)
  })
});
