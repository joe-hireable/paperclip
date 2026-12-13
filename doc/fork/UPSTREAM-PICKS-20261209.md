# Upstream Picks — 2026-12-09

Upstream: `paperclipai/paperclip` at `82e6dac97` (master, 9 Dec 2026).
Fork base: `1f587eb83b` (joe-hireable/paperclip).

## Ported in this integration branch

| Upstream PR | What it fixes | Branch |
|---|---|---|
| #15383 (`6520046f3`) | Legacy conversation turn cancelled before dispatch blocks pause forever. Adds `legacyBeforeDispatch` proof to `isCancelledNativeStartup` for conversation adapters (claude_local, codex_local, grok_local, cursor). Refs #18147. | `harness/stuck-pause-fixes` |
| #21788 (`f71aa135a`) | Lifecycle worker retries pending host step every 2s with no reason and no backoff. Adds `agentExecutionStopBlocker()` with reason strings, exponential backoff from 2s to 60s cap, and `pendingReason`/`pendingPasses` on the lifecycle operation. | `harness/stuck-pause-fixes` |
| #23929 (`5eb9bff05`) | Redact flattened credential paths in HTTP failure logs. Connector setup bodies carry credential fields as flattened config paths; the redaction policy now matches the terminal segment of a dotted path. | `harness/integration-20261209` (direct) |

## New in this integration (not upstream)

| Item | What it does | Branch |
|---|---|---|
| Per-lane usage roll-up | Read-only `GET /issues/:id/usage-rollup` aggregating the issue tree: runs, model calls, tokens, cache-hit %, cost, compactions, review rounds. | `harness/lane-usage-rollup` |
| CLI context-usage | `paperclipai issue context-usage <id>` — existing endpoint, missing CLI wrapper. | `harness/lane-usage-rollup` |
| CLI wake diagnostics | `paperclipai issue diagnostics:wakes <id>` — existing endpoint, missing CLI wrapper. | `harness/lane-usage-rollup` |
| Skipped-wake visibility | `issue.wake_skipped` activity entry when a wake is dropped because wakeOnDemand or heartbeat is disabled, de-duped per issue+reason per hour. | `harness/skipped-wake-visibility` |
| SSH lease abandonment | SSH `pending_cleanup` leases are marked `abandoned` after 3 escalated passes past the backoff cap, so the agent's pause can complete. Remote data is never deleted. Refs upstream #17291, #15120. | `harness/ssh-lease-cleanup` |
| Host memory guard | Opt-in `PAPERCLIP_MIN_AVAILABLE_MEMORY_MB` env var. When free memory is below the floor, queued runs wait instead of starting. Reads `/proc/meminfo` MemAvailable with `os.freemem()` fallback. | `harness/low-memory-guard` |

## Ported 12 Dec 2026 (`harness/upstream-picks-20261212`)

| Upstream PR | What it fixes |
|---|---|
| #24324 (`723fccb78`) | Retry idempotent reads after a socket-level database connect failure. A transient TCP reset no longer crashes the request. |
| #14443 (`a99b67ed5`) | Support nested repositories with empty Git templates. Adapters no longer fail when the workspace has an empty `.git/refs/heads/`. |
| #13567 (`3ad81da3e`) | Default the Summarizer built-in to 1 concurrent run. Previously deferred; now ported clean. |
| #24076 (`888ee99de`) | Give the skill import queue its own lock to stop deadlocks. Concurrent skill imports no longer block each other. |
| #23957 (`b382d4675`) | Treat a malformed comment id as not found in getComment. Invalid UUIDs no longer throw 500. |
| #23657 (`6bab02725`) | claude-local: accept any validity in the setup-token success line. Older token formats no longer fail setup. |
| #23519 (`58d4f0d6f`) | Resolve SSH privateKeySecretRef before unsaved draft probes. SSH environments with secret-referenced keys no longer fail the connection test. |
| #23351 (`0349ce3bb`) | Stop upkeep of committed native runs from refreshing the agent heartbeat. Stale heartbeat timestamps no longer mask a dead agent. |
| #23277 (`983eb5c47`) | Reject a two-assignee update before stopping the outgoing run. A race between two assignments no longer leaves two runs active. |
| #24539 (`0649f3492`) | Check image signatures before decoding inbound media. Malformed images no longer crash the media pipeline. |
| #24475 (`03b18645f`) | Correct when allowed hostnames are enforced in the CLI. Hostname validation now runs at connect time, not at every request. |
| #23236 (`c90a6ccb4`) | Ignore system cleanup of a routine's own run tasks in the activity gate. Routine cleanup no longer blocks the routine's next run. |
| #23196 (`c9d296880`) | CLI instructions-file:put sends the server's base revision or hash. File updates no longer silently overwrite concurrent edits. |
| #23676 (`c40dd03fb`) | Preserve stdin during non-interactive backups. Piped database restores no longer lose input when the CLI prompts. |

## Recommended but not ported

| Upstream PR | What it would give | Risk / effort | Why deferred |
|---|---|---|---|
| #13443 (`e5227cf31`) | Skip stranded recovery while the company is paused | M — 6 merge conflicts in budgets.ts, queue.test.ts, recovery/service.ts | Merge conflicts in 3 files across critical recovery paths |
| #22447 (`611dc6858`) | Continue a lost turn on a resumed warm session | M — merge conflicts in both runner files | runner's native-session-runtime has diverged significantly |
| #22512 (`cf0ba4d9e`) | Continue a resume the environment refuses in a fresh session | M — 8 files, touches provider capacity retry and session executor | Too many files in native-runtime internals |
| #24544 (`cab3913eb`) | Redact credential headers and URL queries in logs and telemetry | M — missing `looksLikeCredentialToken` from shared, 4 conflicts | Depends on a shared-package function not in this fork |
| #24598 (`c4e080ec2`) | Stop fresh-continuation from looping exhausted wait-retry runs | M — continuation-cause.ts deleted in fork | File structure diverged |
| #24505 (`dc663949a`) | Stop retrying low-trust secret binding denials | S — 1 missing file, 1 conflict | Recovery service diverged |
| #24481 (`9d3d52b8a`) | Continue a task whose refused-resume successor never started | M — both files deleted in fork | fresh-continuation-fallback.ts diverged |
| #24332 (`94a904fb6`) | Prevent refused blocked-task continuations from looping | M — 3 missing files | assigned-work sweep diverged |
| #24334 (`fb411bc61`) | Recover in_progress issues stranded after a succeeded native run | M — 6 missing files | Recovery sweep diverged |
| #22982 (`079fb1fe6`) | Env-name secret guardrails, collision recovery | M — touches secrets service and routes | Requires careful testing of secret management paths |
| #24149 (`ef915a99d`) | Preserve operator Stop during recovery | M — touches many recovery paths | High merge risk |
| #23938 (`dfc6557ab`) | Harden full-disk read-only save | M — sandbox-specific | SSH environments don't use sandboxes |
| #24151 (`508f85525`) | Restart incomplete bootstrap in sandbox with unsaved workspace | M — sandbox lifecycle | Sandbox-specific |

## Database migrations

None introduced. All changes are code-only. No new tables, no schema changes.

## Deploy / rollback checklist

### Pre-deploy

1. **Back up the database.** `pg_dump` the production database into a file. Keep this file until the new build is verified.
   ```sh
   pg_dump "$DATABASE_URL" -Fc -f backup-$(date +%Y%m%d-%H%M%S).dump
   ```
2. **Review the branch diff.**
   ```sh
   git diff harness/base-1f587eb..harness/integration-20261209 --stat
   ```

### Build in a separate worktree

Build the new code without touching the live repo. Use low-memory mode
for the typecheck to stay under ~4 GB instead of the ~10 GB that the
default parallel typecheck needs:

```sh
cd /path/to/live/repo
git fetch origin
git worktree add /opt/paperclip-staging harness/integration-20261209
cd /opt/paperclip-staging
pnpm install
PAPERCLIP_TYPECHECK_LOW_MEMORY=1 node scripts/typecheck-low-memory.mjs
pnpm --filter @paperclipai/server build
```

### Hold agents that must stay stopped

Before the switch, the scheduler is live. Any agent whose stuck pause
will now complete (for example a stuck SSH lease) will start running
unless it has an explicit hold. Put a manual hold on every agent that
must stay stopped and is not already fully paused:

```sh
# Find agents stuck in pausing:
curl -s http://localhost:3100/api/agents | \
  jq '.[] | select(.lifecycleState == "pausing")'

# For each one that must stay stopped:
curl -X POST http://localhost:3100/api/agents/<id>/pause \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <board-token>' \
  -d '{"reason": "manual"}'
```

This pushes a `"manual"` hold into `lifecycle_holds`
(`server/src/modules/agent-lifecycle/adapters/postgres.ts`, line 55).
Verify with `GET /api/agents/:id` that `lifecycle_holds` contains
`"manual"` before proceeding.

### Verify against a scratch database copy

Restore the backup into a temporary database and boot the staging build against it:

```sh
createdb paperclip_staging
pg_restore -d paperclip_staging backup-*.dump
DATABASE_URL="postgresql://...paperclip_staging" \
  PAPERCLIP_MIN_AVAILABLE_MEMORY_MB=2048 \
  PORT=3200 \
  node /opt/paperclip-staging/server/dist/index.js &
STAGING_PID=$!
```

Run health, auth, and functional checks against the staging instance:

```sh
curl -sf http://localhost:3200/api/health
curl -sf http://localhost:3200/api/companies
# Verify an agent can be paused and resumed via the API:
# curl -X POST http://localhost:3200/api/agents/<id>/pause -H 'Authorization: ...'
# curl -X POST http://localhost:3200/api/agents/<id>/resume -H 'Authorization: ...'
```

Stop the staging instance:

```sh
kill $STAGING_PID
dropdb paperclip_staging
```

### Switch the live service

1. **Stop the live board.** Gracefully stop the running server process.
2. **Point the live repo at the staging worktree build, or check out the branch.**
   ```sh
   cd /path/to/live/repo
   git checkout harness/integration-20261209
   pnpm install
   pnpm build
   ```
3. **No migrations required.** No `pnpm db:generate` or `pnpm db:migrate` step needed.
4. **Optional: set memory guard.**
   ```sh
   export PAPERCLIP_MIN_AVAILABLE_MEMORY_MB=2048  # or omit to leave disabled
   ```
5. **Start the live board.** Start the server process.

### Post-deploy health checks

1. `curl http://localhost:3100/api/health` — should return 200.
2. `curl http://localhost:3100/api/companies` — should list companies.
3. Pause an agent and confirm it reaches `paused` within 60 seconds (not stuck in `pausing`).
4. Resume the agent and confirm it reaches `ready`.
5. If `PAPERCLIP_MIN_AVAILABLE_MEMORY_MB` is set, confirm queued runs wait when memory is low.
6. A stuck SSH lease settles as abandoned after about 3 escalated sweep
   passes (each at the 30-minute post-cap retry interval, or immediately
   after a server restart that resets the in-flight tracking). The agent's
   pause completes on the next lifecycle tick after the lease settles.

### Rollback

1. **Stop the live board.**
2. **Switch back to the previous known-good revision.**
   ```sh
   # To roll back the Dec 12 picks only:
   git checkout 3034b554d   # harness/integration-20261209 before picks
   # To roll back everything to the original base:
   git checkout 1f587eb83b
   ```
3. **Rebuild.**
   ```sh
   pnpm install
   PAPERCLIP_TYPECHECK_LOW_MEMORY=1 node scripts/typecheck-low-memory.mjs
   pnpm --filter @paperclipai/server build
   ```
4. **No migration rollback needed** (no migrations were added).
5. **Start the live board.**
6. Any `abandoned` SSH leases from the new code remain in the DB as `retained/abandoned`; they are inert records and do not affect the old code's behavior.
7. **Clean up.** Remove the staging worktree: `git worktree remove /opt/paperclip-staging`

### Stuck-pause hold warning

When this branch resolves a stuck pause (for example by abandoning an SSH
lease), the agent's `pausing` lifecycle completes. If the original manual
hold was dropped by a `resume` command that arrived while the agent was
still `pausing`, the completed pause transitions to `resuming` → `ready`
instead of `paused`. This is a known upstream behavior (findings PR F,
parked) and is **not changed by this branch**.

Before switching to this branch, check every agent whose lifecycle is
stuck in `pausing`:

```sql
SELECT id, name, lifecycle_state, lifecycle_holds, lifecycle_error
FROM agents WHERE lifecycle_state = 'pausing';
```

If `lifecycle_holds` is empty (`[]`), the agent will end up `ready`
(running) once its pause completes. To keep it paused, re-issue a pause
hold before switching:

- **API:** `POST /api/agents/:id/pause` with reason `"manual"` — this
  pushes a `"manual"` hold into `lifecycle_holds`
  (`server/src/modules/agent-lifecycle/adapters/postgres.ts`, line 55:
  `if (command === "pause") holds = [...new Set([...holds, reason])]`).
- **UI:** the Pause button on the agent detail page.
- **Direct SQL** (last resort):
  ```sql
  UPDATE agents
  SET lifecycle_holds = lifecycle_holds || '"manual"'::jsonb
  WHERE id = '<agent-id>'
    AND lifecycle_state = 'pausing'
    AND NOT lifecycle_holds @> '"manual"'::jsonb;
  ```

After switching, confirm the agent is `paused` (not `ready`) with
`GET /api/agents/:id`. If it went to `ready`, pause it again through the
API or UI.

### Risks

- The `legacyBeforeDispatch` proof admits cancelled runs that the old code kept blocked. Guards: requires expired controller-boot-id from a different server boot, no execution evidence, no active leases. The same upstream proof has been in production since December 5.
- The lifecycle backoff changes retry timing from constant 2s to 2s→60s exponential. A legitimate short-lived blocker still sees the first retry at 2s.
- The SSH lease abandonment marks a lease as `abandoned` after 3 escalated passes past the backoff cap. If the SSH host becomes reachable later, the lease will not be retried automatically. Remote workspace data is preserved.
- The memory guard is off by default (`PAPERCLIP_MIN_AVAILABLE_MEMORY_MB` unset). When enabled, it only delays run starts; it never kills or pauses running work.
- The credential-path redaction (#23929) makes log redaction more aggressive. A key like `credentials.oauthClientSecret` now has its value redacted by matching the terminal segment `oauthClientSecret`. False positives are possible only if a non-sensitive key ends with a sensitive name, which is unlikely.
