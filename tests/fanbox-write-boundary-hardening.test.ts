import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

import { describe, expect, it } from "vitest"

const SCRIPT = resolve("scripts/fanbox-launcher.py")

// No site/user imports, sockets, project launch, or writes are allowed in these stdlib probes.
const BOOTSTRAP = String.raw`
import json, os, sys, types
payload = json.loads(sys.argv[1])
denied = []
sentinels = []
protected = {os.path.normcase(os.path.abspath(p)) for p in payload["protected"]}
write_flags = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND | os.O_EXCL
def audit(event, args):
    blocked = event.startswith(("socket.", "subprocess.", "os.spawn", "os.posix_spawn", "os.startfile"))
    blocked = blocked or event in {
        "os.system", "os.exec", "os.remove", "os.rename", "os.mkdir", "os.rmdir",
        "os.chmod", "os.chown", "os.truncate", "os.link", "os.symlink", "os.utime",
        "shutil.copyfile", "shutil.copymode", "shutil.copystat"
    }
    if event == "open":
        filename, mode, flags = args
        blocked = bool(mode and any(c in mode for c in "wax+")) or bool((flags or 0) & write_flags)
        if isinstance(filename, (str, bytes)):
            blocked = blocked or os.path.normcase(os.path.abspath(filename)) in protected
    if blocked:
        denied.append(event)
        raise RuntimeError("inert boundary rejected " + event)
sys.addaudithook(audit)
try:
    source = open(payload["script"], "rb").read()
    if payload["cli"]:
        sys.argv = [payload["script"], "TEST-TASK", "--write-back"]
        exec(compile(source, payload["script"], "exec"), {"__name__": "__main__", "__file__": payload["script"]})
    else:
        module = types.ModuleType("fanbox_launcher")
        module.__file__ = payload["script"]
        exec(compile(source, payload["script"], "exec"), module.__dict__)
        def forbidden(name):
            def reject(*args, **kwargs):
                sentinels.append(name)
                raise RuntimeError("inert boundary rejected " + name)
            return reject
        for name in ("load_json", "launch_project", "watch_files"):
            setattr(module, name, forbidden(name))
        exec(payload["probe"])
finally:
    print("DCOS_INERT_BOUNDARY=" + json.dumps({"denied": denied, "sentinels": sentinels}))
`

function resolvePythonExecutable(): string {
  const configured = process.env.DCOS_INERT_TEST_PYTHON?.trim()
  if (configured && isAbsolute(configured)) {
    const expectedSha = process.env.DCOS_INERT_TEST_PYTHON_SHA256?.trim()
    if (expectedSha) {
      const stat = lstatSync(configured)
      const actual = createHash("sha256").update(readFileSync(configured)).digest("hex")
      if (!stat.isFile() || stat.isSymbolicLink() || actual !== expectedSha.toLowerCase()) {
        throw new Error("Fanbox inert Python provenance mismatch")
      }
    }
    return configured
  }

  for (const candidate of ["python", "python3"]) {
    const probe = spawnSync(candidate, ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
    })
    const resolved = probe.stdout?.trim()
    if (probe.status === 0 && resolved && isAbsolute(resolved)) {
      return resolved
    }
  }
  throw new Error("Unable to locate a local Python interpreter for FanBox tests")
}

function runPython(probe: string, cli = false) {
  const python = resolvePythonExecutable()
  const cwd = mkdtempSync(join(tmpdir(), "dcos-fanbox-inert-"))
  try {
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test" }
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(systemroot|windir)$/i.test(key)) env[key] = value
    }
    Object.assign(env, { HOME: cwd, USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TEMP: cwd, TMP: cwd })
    const result = spawnSync(python, ["-I", "-S", "-B", "-X", "utf8", "-c", BOOTSTRAP, JSON.stringify({
      script: SCRIPT, probe, cli,
      protected: [resolve("data/tasks.json"), resolve("data/projects.json")],
    })], { cwd, env, encoding: "utf8", shell: false, windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 })
    expect(result.error).toBeUndefined()
    const lines = result.stdout.split(/\r?\n/)
    const boundary = lines.find((line) => line.startsWith("DCOS_INERT_BOUNDARY="))
    expect(boundary, result.stderr).toBeDefined()
    expect(JSON.parse(boundary!.slice("DCOS_INERT_BOUNDARY=".length))).toEqual({ denied: [], sentinels: [] })
    return { ...result, stdout: lines.filter((line) => line !== boundary).join("\n") }
  } finally {
    // Only remove the newly created direct child of this run's temp directory.
    rmSync(cwd, { recursive: true, force: true })
  }
}

describe("P4 FanBox write boundary hardening", () => {
  it("removes the local data/tasks.json write-back primitive", () => {
    const source = readFileSync(SCRIPT, "utf8")
    expect(source).not.toContain("def save_json(")
    expect(source).not.toContain("def write_back_changes(")
    expect(source).not.toContain("save_json(TASKS_PATH")
    expect(source).toContain("direct data/tasks.json writes are disabled")
    expect(source).toContain("/api/fanbox")
  })

  it("fails closed before task loading when --write-back is not paired with --watch and --report", () => {
    const result = runPython("", true)
    expect(result.status).toBe(2)
    expect(result.stdout).toContain("no longer writes data/tasks.json directly")
    expect(result.stdout).toContain("requires both --watch and --report")
  })

  it("routes write-back claims through /api/fanbox and requires admission provenance", () => {
    const probe = String.raw`
captured = {"calls": 0}
class Response:
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self):
        return json.dumps({"success": True, "externalActionAdmissionRef": "P4-EAA-" + "a" * 64}).encode("utf-8")

def fake_urlopen(request, timeout=10):
    captured["calls"] += 1
    captured["url"] = request.full_url
    captured["headers"] = {k.lower(): v for k, v in request.header_items()}
    captured["body"] = json.loads(request.data.decode("utf-8"))
    return Response()

module.urllib.request.urlopen = fake_urlopen
ok = module.report_to_dcos(
    "TASK-1",
    ["log"],
    [{"path": "a.ts", "action": "modified", "timestamp": "2026-08-24T19:00:00"}],
    dcos_url="http://localhost:3000",
    api_key="test-key",
    governance_ticket_id="P4-WRITE-1",
    external_action_policy_ref="policy:p4:fanbox:1",
    request_id="request-1",
    require_write=True,
)
print(json.dumps({"ok": ok, **captured}))
`
    const result = runPython(probe)
    expect(result.status, result.stderr).toBe(0)
    const line = result.stdout.trim().split(/\r?\n/).at(-1)
    const value = JSON.parse(line ?? "{}")
    expect(value.ok).toBe(true)
    expect(value.calls).toBe(1)
    expect(value.url).toBe("http://localhost:3000/api/fanbox")
    expect(value.headers).toMatchObject({
      "x-dcos-api-key": "test-key",
      "x-dcos-p4-ticket-id": "P4-WRITE-1",
      "x-dcos-p4-policy-ref": "policy:p4:fanbox:1",
      "x-dcos-idempotency-key": "request-1",
    })
    expect(value.body).toMatchObject({ taskId: "TASK-1", executionLog: ["log"] })
  })

  it("does not treat a dry-run API response as successful write-back", () => {
    const probe = String.raw`
captured = {"calls": 0}
class Response:
    def __enter__(self): return self
    def __exit__(self, *args): return False
    def read(self): return json.dumps({"success": True, "dryRun": True}).encode("utf-8")
def fake_urlopen(request, timeout=10):
    captured["calls"] += 1
    return Response()
module.urllib.request.urlopen = fake_urlopen
ok = module.report_to_dcos("TASK-1", ["log"], api_key="k", require_write=True)
print(json.dumps({"ok": ok, **captured}))
`
    const result = runPython(probe)
    expect(result.status, result.stderr).toBe(0)
    const line = result.stdout.trim().split(/\r?\n/).at(-1)
    const value = JSON.parse(line ?? "{}")
    expect(value.ok).toBe(false)
    expect(value.calls).toBe(1)
  })
})
