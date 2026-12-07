# Contributing to DCOS

Thanks for looking. DCOS is a local-first multi-agent control plane, and the most useful
contributions are usually **boundary reports and failing tests**, not new features — see the
last section for why.

## Requirements

- Node.js 18+ (20+ recommended; CI runs Node 22)
- No database, no cloud account, no API keys needed to run the demo

## Quick start

```bash
git clone https://github.com/chensitrone/dcos.git
cd dcos
npm install
npm run demo
```

`npm run demo` seeds a throwaway board (`.demo-data/`) and starts the dev server — open
<http://127.0.0.1:3000/collab>. It never touches your real `data/`.

For a plain dev server without seeding:

```bash
npm run dev            # http://127.0.0.1:3000
```

To re-seed without starting the server: `npm run demo:seed`.

## Before you open a PR

Run the exact four checks CI executes (`.github/workflows/ci.yml`). All four must pass:

```bash
npm run lint           # eslint .
npm run typecheck      # tsc --noEmit
npm run validate:board # validates data/court_board.json
npm test               # vitest run
```

Optional local checks (not currently gated in CI):

```bash
npm run test:conformance # 13 L2 adversarial governance conformance tests
npm run test:watch       # watch mode
npm run build            # next build (runs validate:board as prebuild)
```

If a test fails, please say so in the PR description rather than dropping it from the diff.

## PR conventions

- **One logical change per PR.** A fix plus an unrelated refactor is two PRs.
- **Describe what and why**, and include evidence: the command you ran and its output.
  "Tests pass" without output is not evidence.
- **Don't reformat files you didn't otherwise change.** Large whitespace/line-ending diffs
  make a security-relevant review impossible.
- **New behaviour needs a test.** Bug fixes should come with the test that fails before and
  passes after.
- **Keep the diff reviewable.** If it's unavoidable that a change touches many files, say so
  up front and explain why.

## Code conventions that actually matter

These are enforced by review, not by tooling:

- **API routes follow the existing pattern** — see `app/api/court-board/comment/route.ts`:
  `export const dynamic = "force-dynamic"`, `export const runtime = "nodejs"`, API-key auth
  on writes, explicit `typeof` validation of every body field, 4xx instead of a thrown raw
  exception, and **dry-run by default** (`DCOS_ALLOW_JSON_WRITE` gates persistence).
- **Never write `data/*.json` directly from a new route.** Go through the existing store and
  its transaction/state machine. A global write flag is not a replacement for an endpoint's
  contract.
- **Treat `data/court_board.json` as a contract.** It is validated by `npm run validate:board`
  and it is runtime state as well as seed data — don't hand-edit it to make a test pass.
- **Don't trust the network is local.** Bind loopback; validate forwarded headers per hop
  instead of trusting `X-Forwarded-For`.
- **Comments in English or Chinese are both fine** — the codebase has a long Chinese-comment
  history and converting it is not a useful PR. User-facing docs (README) are English.

## Tests and fixtures

- Tests must not write into the repository. Use a temp directory (`os.tmpdir()` / `mkdtemp`).
- Fixtures under `tests/fixtures/**` are read by tests; if a test needs to mutate one, copy it
  to a temp dir first and mutate the copy.
- Generated artifacts (`test-results/`, `.review-acl-*/`, per-fixture `GEMINI.md` and
  `agents.disabled-4x-backup/`) are gitignored — don't commit them.

## Reporting bugs

Use the issue templates. For anything that smells like a boundary bypass, **stop and follow
[SECURITY.md](./SECURITY.md) instead** — do not open a public issue.

## Where the project needs help most

The hardest part of this project is not adding features; it is proving the boundaries hold
under concurrency. Concretely valuable contributions:

- A reproducible test showing two concurrent writers both succeeding, or a stale
  `expectedResourceHash` being accepted
- A case where a write path reaches a store without passing the bridge
- A case where a general write credential can approve its own work

If you're adding a feature, please open an issue to discuss the boundary it introduces first.

## License

Contributions are accepted under the repository's [MIT License](./LICENSE).
