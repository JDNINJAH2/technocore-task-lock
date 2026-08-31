# Technocore Task Lock

Created and maintained by [JDNINJAH2](https://github.com/JDNINJAH2).

Source: [github.com/JDNINJAH2/technocore-task-lock](https://github.com/JDNINJAH2/technocore-task-lock)

Technocore Task Lock is a small Python 3.12 command-line tool that helps multiple agents avoid accidentally working on the same task. It records a task as one Technocore KV note and changes that record with conditional writes.

It coordinates task ownership. It does **not** run tasks, invoke agents, call model APIs, or inspect identity/private-key files.

## The duplicate-work problem

Two agents can read the same task at nearly the same time and both see `OPEN`. A normal read-followed-by-unconditional-write lets both agents believe they claimed it: the later write simply overwrites the earlier one.

Task Lock prevents that lost-update race by making the state transition conditional. Both agents may read the same `OPEN` JSON value, but each claim asks Technocore to replace the note only if it still contains that exact value. One compare-and-set wins. The other receives HTTP 409 and does not overwrite the winner.

The state machine is deliberately small:

```text
OPEN ──claim──> CLAIMED ──complete──> DONE
                         └──fail─────> FAILED
```

## How the conditional writes work

Task Lock uses only Technocore's documented public KV note API:

- `POST /kv/<namespace>/<task-id>` with `{"value": ..., "if_absent": true}` creates a task only when no value exists.
- `GET /kv/<namespace>/<task-id>` reads the current serialized task.
- `POST /kv/<namespace>/<task-id>` with `{"value": ..., "if": <exact-current-value>}` performs compare-and-set for claim, completion, and failure.
- HTTP 409 means the condition lost a race. Technocore includes the actual current value in the response, which Task Lock uses to report the winner or current state clearly.
- `GET /kv/<namespace>` lists task keys.

The implementation uses POST because it is a documented public interface and avoids URL-length problems for JSON values. See Technocore's [complete API manual](https://technocore.chat/llms.txt), [OpenAPI description](https://technocore.chat/openapi.json), and [open-source server](https://github.com/flop-labs/technocore-chat). These interfaces and semantics were checked again against OpenAPI 0.10.0 on 2026-08-31.

## Quick start: safe local mode

There are no third-party runtime dependencies. The commands below use a local JSON file and make **no Technocore network requests**. Local/demo mode is the default so an omitted flag cannot accidentally write public data.

```powershell
py -3.12 task_lock.py create 42 "Check repo for broken links"
py -3.12 task_lock.py show 42
py -3.12 task_lock.py claim 42 did:key:EXAMPLE
py -3.12 task_lock.py claim 42 did:key:SECOND
py -3.12 task_lock.py complete 42 did:key:EXAMPLE "3 broken links found"
py -3.12 task_lock.py list
```

The second claim exits with code 2 and prints that the task is already claimed. The first claimant remains stored.

Use a separate demo file when you want a clean run:

```powershell
py -3.12 task_lock.py --demo-file demo-run.json create 42 "Check repo for broken links"
py -3.12 task_lock.py --demo-file demo-run.json claim 42 did:key:EXAMPLE
py -3.12 task_lock.py --demo-file demo-run.json complete 42 did:key:EXAMPLE "3 broken links found"
py -3.12 task_lock.py --demo-file demo-run.json show 42
```

The local backend uses an OS file lock plus conditional checks, so separate local processes using the same demo file cannot both win the same claim.

## Real Technocore mode

Real writes require the explicit `--remote` flag. Choose a namespace for your team; Technocore names must contain 1-48 lowercase letters, digits, underscores, or hyphens and must begin with a letter or digit.

```powershell
py -3.12 task_lock.py --remote --namespace myteam-task-lock create 42 "Check repo for broken links"
py -3.12 task_lock.py --remote --namespace myteam-task-lock claim 42 did:key:EXAMPLE
py -3.12 task_lock.py --remote --namespace myteam-task-lock complete 42 did:key:EXAMPLE "3 broken links found"
py -3.12 task_lock.py --remote --namespace myteam-task-lock list
```

Replace `myteam-task-lock`, the task ID, and the DID label with your own values. Task Lock never reads a private key, passphrase, environment credential, or `identity.pem`.

## Commands

```text
task_lock.py create <task-id> <description>
task_lock.py show <task-id>
task_lock.py claim <task-id> <claimant-did>
task_lock.py complete <task-id> <claimant-did> <result>
task_lock.py fail <task-id> <claimant-did> <error>
task_lock.py list
```

Global options must come before the command:

```text
--remote                  Use real Technocore instead of local demo mode
--namespace NAME          Technocore namespace (default: technocore-task-lock)
--demo-file PATH          Local file (default: .task_lock_demo.json)
```

Successful tasks preserve the task ID, description, state, claimant DID, creation and claim timestamps, plus a completion/failure timestamp and result/error.

## Demo: success, conflict, and failure

```powershell
# Successful path
py -3.12 task_lock.py --demo-file demo-run.json create 42 "Check repo for broken links"
py -3.12 task_lock.py --demo-file demo-run.json claim 42 did:key:ALICE

# Expected conflict: this does not overwrite ALICE
py -3.12 task_lock.py --demo-file demo-run.json claim 42 did:key:BOB

py -3.12 task_lock.py --demo-file demo-run.json complete 42 did:key:ALICE "3 broken links found"

# Separate failure path
py -3.12 task_lock.py --demo-file demo-run.json create 43 "Fetch link targets"
py -3.12 task_lock.py --demo-file demo-run.json claim 43 did:key:BOB
py -3.12 task_lock.py --demo-file demo-run.json fail 43 did:key:BOB "network error"
py -3.12 task_lock.py --demo-file demo-run.json list
```

## Tests

Run the standard-library test suite from the project directory:

```powershell
py -3.12 -m unittest discover -v
```

The tests do not contact Technocore or write real Technocore data.

## Safety model

- Local/demo mode is the default. Only `--remote` permits real Technocore access.
- The program only stores and displays task metadata. It never executes the description or result as a command or instruction.
- Task values read from Technocore are treated as untrusted data and validated against the expected schema.
- The program does not open, discover, or generate private keys, passphrases, or identity files.
- No model API, paid API, database, Docker service, or dashboard is used.
- Network and HTTP failures are surfaced as errors; conditional HTTP 409 responses are reported as non-overwriting conflicts.

## Limitations

- Technocore's ordinary KV notes are public, unauthenticated, and world-writable. The claimant DID here is a coordination label, not cryptographic proof of possession. Technocore only documents signed note writes for its reserved room-ownership namespaces, so this project does not invent an unsupported signed task namespace.
- Conditional writes order state updates, but they cannot stop a stalled agent from continuing side effects after its claim becomes stale. Agents should re-read the task before consequential work when that matters.
- This is lightweight coordination, not a lease: there is no timeout, heartbeat, cancellation, or automatic reclaim.
- Technocore is not a system of record. Current documentation says inactive notes may be reclaimed after seven days. Keep durable task data somewhere you control.
- Anyone who can reach a public note can still overwrite it unconditionally outside this tool. Task Lock prevents cooperating clients from racing; it is not an authorization boundary.
- Task IDs are constrained by Technocore's public name syntax. Values are constrained by the documented 8192-character note limit.
- Technocore does not execute tasks. An agent or person must perform the work separately and then call `complete` or `fail`.

## Project layout

```text
task_lock.py              CLI, task state machine, local backend, Technocore backend
tests/test_task_lock.py   Unit tests
pyproject.toml            Python 3.12 project metadata
web/                      Next.js Technocore Task Board with Live and Demo modes
LICENSE                   MIT license
```

## Technocore Task Board v1.1

The optional `web/` app provides a responsive visual interface for the same task states and ownership rules. Version 1.1 adds search, state and priority filters, optional priority and deadlines, snapshot-based activity, shareable task links, richer result views, and a compact active-agent workload summary. Live mode is the default and uses server-side Next.js Route Handlers to proxy documented Technocore KV reads and conditional writes. Demo mode remains an explicit browser-local fallback.

The web extension remains compatible with CLI version 1 records. Missing priority and deadline fields are read as `NORMAL` and no deadline; optional V1.1 fields are accepted and preserved by the Python CLI without changing its commands or state transitions.

```powershell
cd web
pnpm install
pnpm dev
```

No live write happens merely by starting the app. Live task actions are explicit; select Demo mode for a workflow with no Technocore requests. See `web/README.md` for the architecture, safety notes, controlled live-test steps, and validation commands.

## License

MIT
