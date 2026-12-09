# Upstream Picks — 2026-12-09

Upstream: `paperclipai/paperclip` at `82e6dac97` (master, 9 Dec 2026).
Fork base: `1f587eb83b` (joe-hireable/paperclip).

## Ported in this integration branch

| Upstream PR | What it fixes | Branch |
|---|---|---|
| #15383 (`6520046f3`) | Legacy conversation turn cancelled before dispatch blocks pause forever. Adds `legacyBeforeDispatch` proof to `isCancelledNativeStartup` for conversation adapters (claude_local, codex_local, grok_local, cursor). Refs #18147. | `cursor/stuck-pause-fixes-e5ed` |
| #21788 (`f71aa135a`) | Lifecycle worker retries pending host step every 2s with no reason and no backoff. Adds `agentExecutionStopBlocker()` with reason strings, exponential backoff from 2s to 60s cap, and `pendingReason`/`pendingPasses` on the lifecycle operation. | `cursor/stuck-pause-fixes-e5ed` |

## New in this integration (not upstream)

| Item | What it does | Branch |
|---|---|---|
| Per-lane usage roll-up | Read-only `GET /issues/:id/usage-rollup` aggregating the issue tree: runs, model calls, tokens, cache-hit %, cost, compactions, review rounds. | `cursor/lane-usage-rollup-e5ed` |
| CLI context-usage | `paperclipai issue context-usage <id>` — existing endpoint, missing CLI wrapper. | `cursor/lane-usage-rollup-e5ed` |
| CLI wake diagnostics | `paperclipai issue diagnostics:wakes <id>` — existing endpoint, missing CLI wrapper. | `cursor/lane-usage-rollup-e5ed` |
| Skipped-wake visibility | `issue.wake_skipped` activity entry when a wake is dropped because wakeOnDemand or heartbeat is disabled, de-duped per issue+reason per hour. | `cursor/skipped-wake-visibility-e5ed` |
| SSH lease abandonment | SSH `pending_cleanup` leases that exhaust 10 retries are marked `abandoned` so the agent's pause can complete. Remote data is never deleted. Refs upstream #17291, #15120. | `cursor/ssh-lease-cleanup-e5ed` |
| Host memory guard | Opt-in `PAPERCLIP_MIN_AVAILABLE_MEMORY_MB` env var. When free memory is below the floor, queued runs wait instead of starting. Reads `/proc/meminfo` MemAvailable with `os.freemem()` fallback. | `cursor/low-memory-guard-e5ed` |

## Recommended but not ported

| Upstream PR | What it would give | Risk / effort | Why deferred |
|---|---|---|---|
| #23938 (`dfc6557ab`) | Harden full-disk read-only save, reclaim sandbox caches, rotate low-space sandboxes | M — touches workspace recovery and sandbox rotation | Sandbox-specific; SSH environments don't use sandboxes |
| #23929 (`5eb9bff05`) | Redact flattened credential paths in HTTP failure logs | S — isolated change | Low risk, would need careful merge (log infrastructure diverged) |
| #22447 (`611dc6858`) | Continue a lost turn on a resumed warm session | M — touches runner warm session lifecycle | Runner-specific; adapters on this fork don't use warm sessions in the same way |
| #22982 (`079fb1fe6`) | Env-name secret guardrails, collision recovery, API-access clarity | M — touches secrets service and routes | Useful but requires careful testing of secret management paths |
| #13443 (`e5227cf31`) | Skip stranded recovery while the company is paused | S — small guard in recovery path | Low risk; could port in a follow-up |
| #13567 (`3ad81da3e`) | Default the Summarizer built-in to 1 concurrent run | S — config default change | Trivial but requires Summarizer to be configured |
| #22512 (`cf0ba4d9e`) | Continue a resume the environment refuses in a fresh session | M — environment session lifecycle | Useful for SSH; moderate merge effort |
| #24143 (`ef9514781`) | Scope warm session close to the destroyed run's providerLeaseId | S — narrow fix | Runner warm session specific |
| #24149 (`ef915a99d`) | Preserve operator Stop during recovery and fix two release test failures | M — touches recovery and test infrastructure | Useful but touches many recovery paths |
| #24151 (`508f85525`) | Restart incomplete bootstrap in the sandbox holding the run's unsaved workspace | M — sandbox/workspace lifecycle | Sandbox-specific |

## Database migrations

None introduced. All changes are code-only. No new tables, no schema changes.

## Deploy / rollback checklist

### Pre-deploy

1. **Back up the database.** `pg_dump` or snapshot the production database before any deployment.
2. **Review the branch diff.** `git diff harness/base-1f587eb..harness/integration-20261209 --stat`
3. **Verify build.** `pnpm install && pnpm build` on the integration branch.

### Deploy

1. **Stop the board.** Gracefully stop the running server process.
2. **Switch to the integration branch.**
   ```sh
   git fetch origin
   git checkout harness/integration-20261209
   pnpm install
   pnpm build
   ```
3. **No migrations required.** No `pnpm db:generate` or `pnpm db:migrate` step needed.
4. **Optional: set memory guard.**
   ```sh
   export PAPERCLIP_MIN_AVAILABLE_MEMORY_MB=2048  # or omit to leave disabled
   ```
5. **Start the board.** Start the server process.

### Health checks

1. `curl http://localhost:3100/api/health` — should return 200.
2. `curl http://localhost:3100/api/companies` — should list companies.
3. Verify agents can pause and resume without getting stuck.
4. If memory guard is set, verify queued runs wait when memory is low.

### Rollback

1. **Stop the board.**
2. **Switch back to the original commit.**
   ```sh
   git checkout 1f587eb83b
   pnpm install
   pnpm build
   ```
3. **No migration rollback needed** (no migrations were added).
4. **Start the board.**
5. Any `abandoned` SSH leases from the new code will remain in the DB as `retained/abandoned`; they are harmless records and won't affect the old code's behavior.

### Risks

- The `legacyBeforeDispatch` proof admits cancelled runs that the old code kept blocked. If a run was cancelled during preparation but somehow still has an active process, the proof's controller-boot-id and lease checks guard against false positives. The same upstream proof has been in production on paperclipai.com since December 5.
- The lifecycle backoff changes retry timing from 2s to 2s→60s. A legitimate short-lived blocker that resolves in <2s will now see a 2s delay (unchanged). A blocker that takes 5-30s will see the first retry at 2s, second at ~3s, third at ~4.5s, etc.
- The SSH lease abandonment marks a lease as `abandoned` after 10 failed cleanup attempts. If the SSH host becomes reachable again, the lease won't be retried. The remote workspace data is preserved.
- The memory guard is off by default and only affects local adapters.
