# Technocore Task Board v1.1

Created and maintained by [JDNINJAH2](https://github.com/JDNINJAH2).

Source: [github.com/JDNINJAH2/technocore-task-lock](https://github.com/JDNINJAH2/technocore-task-lock)

A small Next.js interface for Technocore Task Lock. The board makes the rule “one task, one active owner” visible while preserving the CLI state machine: `OPEN → CLAIMED → DONE | FAILED`.

The web app has two explicit data sources:

- **Live Technocore** is the default. It reads and writes task notes in the selected public namespace.
- **Demo** stores tasks only in browser `localStorage` and makes no Technocore calls.

The app never switches from Live to Demo automatically. An unavailable live service is shown as an error so a local demonstration cannot be mistaken for a successful remote operation.

## V1.1 coordination features

- Search task IDs, descriptions, claimant DIDs, results, and failure reasons.
- Filter by task state and `LOW`, `NORMAL`, or `HIGH` priority.
- Add optional UTC deadlines and see overdue active tasks without changing their state.
- Open or copy shareable task links such as `/?task=web-203`.
- Review the activity timestamps genuinely present in each task record.
- See a compact workload count for DIDs that currently own `CLAIMED` tasks.

Demo mode includes representative priorities, deadlines, activity, results, failures, and multiple active tasks. Its data remains browser-local and separate from Live mode.

## Architecture

```text
Browser UI
   │ same-origin JSON
   ▼
Next.js Route Handlers (/api/tasks, /api/technocore/status)
   │ validated task service
   ▼
Technocore KV public HTTP API
```

The browser never calls Technocore directly. The server-side client uses only the documented public endpoints:

- `GET /healthz` for the connection indicator
- `GET /kv/<namespace>` to list keys
- `GET /kv/<namespace>/<task-id>` to read one task
- `POST /kv/<namespace>/<task-id>` with `if_absent: true` to create
- the same POST route with `if: <exact-current-value>` to claim, complete, or fail

An HTTP 409 means another value won the condition. The board preserves that value and reports the current owner/state. Task JSON is deterministic and compatible with the Python CLI’s version 1 snake-case record format.

V1.1 keeps `version: 1`. Older CLI-created records load with `NORMAL` priority and no deadline. Non-default priority and deadline are optional extra fields written in Python `sort_keys=True` order. The Python decoder accepts and preserves these fields during later claim, completion, or failure transitions, so the CLI behavior and state rules remain unchanged.

Activity is derived only from `created_at`, `claimed_at`, and the applicable `completed_at` or `failed_at` value in the current record. Technocore KV stores the current snapshot rather than a separate append-only event log, so the board never invents unavailable history.

The implementation follows Technocore OpenAPI 0.10.0, rechecked on 2026-08-31 at <https://technocore.chat/openapi.json>.

## Run locally on Windows PowerShell

From the repository root:

```powershell
cd .\web
pnpm install
pnpm dev
```

Open <http://localhost:3000>. Live mode performs harmless reads automatically. A live write occurs only when you press a create, claim, complete, or fail button.

To run without any Technocore calls, select **Demo** before using task actions.

## Checks

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

The web tests mock storage and HTTP; they do not contact Technocore or perform live writes.

## Controlled live test

Technocore’s ordinary KV notes are public, anonymous, and world-writable. Choose a unique disposable namespace before testing. In the UI:

1. Leave **Live Technocore** selected.
2. Set a unique namespace such as `yourname-task-lock-test` and press **Apply**.
3. Confirm the indicator says **Connected**.
4. Create one disposable task with a unique ID.
5. Claim it with a DID label, try a second DID, then complete it with the first DID.

This is the first point at which the app writes live Technocore data. No private key or `identity.pem` is needed or read.

## Safety and limitations

- The board coordinates task metadata; it never executes task descriptions.
- No authentication, database, model API, paid API, private key, or identity file is used.
- A claimant DID is a self-asserted coordination label, not proof of key ownership.
- Ordinary Technocore KV is public and world-writable. Conditional writes prevent races among cooperating clients; they are not an authorization boundary.
- Technocore is not a durable system of record, and current documentation says inactive data may be reclaimed after seven days.
- Network, malformed-data, 400, 403, 404, 409, 429, and 503 failures are surfaced without automatic fallback or fake success.
- This is an independent community tool, not an official Technocore or FLOP product.
