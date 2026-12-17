# Dispatch capacity controls

Opt-in controls that help the dispatch layer use local harness capacity safely.
Every control is off by default: deploying a build that contains them changes
nothing until an operator sets the environment variables below. The server
reads them when it evaluates each run, so a change takes effect without a
restart.

## Pre-dispatch usage gate

Harnesses already report their provider rate-limit windows (Codex
`account/rateLimits/updated`, Claude `rate_limit_event`). The server stores the
merged latest snapshot per agent in `agent_runtime_state.state_json.providerRateLimits`.
The usage gate reads that snapshot before a queued run starts any workspace or
provider work.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAPERCLIP_USAGE_GATE_HOLD_PERCENT` | unset (off) | Hold new work while the fullest live window is at or above this percentage (`1`–`100`). |
| `PAPERCLIP_USAGE_GATE_WARN_PERCENT` | unset | Record a warning run event (and an info log line) at or above this percentage, but still start the work. Ignored when it is not below the hold threshold. Can be used on its own. |
| `PAPERCLIP_USAGE_GATE_STALE_MINUTES` | `180` | Snapshots observed longer ago than this never hold work. |
| `PAPERCLIP_USAGE_GATE_SHARE_UNBOUND_LOGINS` | `false` | Treat agents without an AI connection binding as one account per provider within a company (one shared host CLI login). |

Behaviour:

- **Hold.** The run is cancelled before provider work with the existing
  `provider_limit_wait` error code and `ai_connection_pool_wait` bounded retry,
  so the UI shows "Waiting for usage limit reset" and nothing is dropped.
  `resultJson.providerLimitWait.category` is `usage_gate` and
  `resultJson.providerLimitWait.usageGate` records the window, percentage,
  threshold, scope, observation time, and the agent whose snapshot decided it.
  The retry is scheduled for the window reset, or for the moment the evidence
  goes stale if that comes first, capped at 24 hours.
- **Warn.** A `usage_gate` run event with level `warn` records the window,
  percentage, and threshold; the run continues.
- **Fail open.** Missing snapshots, unparseable snapshots, stale snapshots,
  windows whose reset time has passed, database read errors, and a snapshot
  read that takes longer than 2 seconds never block a run. The provider still enforces its own limit, and the existing
  provider-limit wait handles a real refusal.
- **Exemptions** match the existing provider-limit wait: manual runs, resumed
  admitted runs, conversation turns, and AI connection pool routing always start.

Account grouping:

- Agents bound to the same AI connection (`runtimeConfig.aiConnection` with
  mode `shared` or `delegated`) share one account: the gate takes the fullest
  fresh window reported by any of them, however many agents share it.
- Agents without a binding are gated individually unless
  `PAPERCLIP_USAGE_GATE_SHARE_UNBOUND_LOGINS=true`. Paperclip cannot prove from
  stored config that two unbound agents use the same login (an agent can carry
  its own credential in its environment), so sharing is an operator choice.
- Grouping never crosses companies. Two companies on one host that share a CLI
  login are gated separately.
- Agents whose harness has no reported windows (anything other than Claude and
  Codex harnesses today) are never held.

## Host-wide concurrent run cap

Per-agent `maxConcurrentRuns` limits one agent. The host cap limits how many
local harness runs this server process has in `running` at once, across every
agent and company, so a burst of assignments cannot start more CLI processes
than the machine can hold.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS` | unset (unlimited) | Maximum concurrently running local runs on this instance. |
| `PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_BY_ADAPTER` | unset | Optional per-harness sub-caps, e.g. `codex_local=2,claude_local=1`. Keys are harness types, so a Paperclip runner agent on the Codex harness counts as `codex_local`. Works with or without the instance cap. |
| `PAPERCLIP_MAX_CONCURRENT_LOCAL_RUNS_ADAPTERS` | unset | Optional comma-separated adapter or harness types that count toward the cap. When unset, every adapter except the remote ones (`http`, `cursor_cloud`, `hermes_gateway`, `openclaw_gateway`) counts. A Paperclip runner agent whose provider resolves to one of those remote types does not count either. |

Behaviour:

- The cap is enforced where queued runs are claimed (`startNextQueuedRunForAgent`).
  Runs over the cap stay `queued`; nothing is cancelled or rescheduled, and
  per-agent ordering and limits are unchanged.
- Occupied slots are counted from `heartbeat_runs.status = 'running'`, so a slot
  frees on every path that moves a run out of `running`: success, failure,
  adapter error, timeout, cancel, and orphaned-run recovery after a restart.
  A run left `running` by a crashed process keeps its slot until recovery
  settles it.
- Claims are serialized in-process with a reservation for rows that are about
  to commit, so two agents cannot both take the last slot.
- Agents waiting for a slot are served in the order they started waiting. A
  start that does not come from that line (an agent promoting its own next run
  after one finishes, or a fresh wake) does not take a slot ahead of an earlier
  waiter on the same cap: the agent joins the back of the line and the line is
  served. A busy agent therefore cannot keep reclaiming the slot its own run
  just freed.
- When any agent's queue pass finishes, waiting agents are retried oldest
  first. If an earlier agent's retry is refused, the next one gets the slot. A
  slot that frees during a pass triggers another pass straight away; a
  30-second re-check covers terminal paths that do not run a queue pass.
- An agent leaves the waiting list only when its retry claims a run, or when it
  has nothing queued or is no longer invokable. If the retry is refused (host
  memory guard, per-agent limit, scheduling suppressed) or throws, the agent
  keeps its place and is retried on the next freed slot or re-check. An agent
  that claimed some runs but still has more queued goes to the back of the
  line.
- An info log line is written the first time an agent starts waiting.

Limitations:

- The cap is per server process. Two Paperclip processes on one host each
  enforce their own cap (this matches the existing in-process per-agent start
  lock).
- Runs that are already `running` when the cap is lowered are not stopped; new
  work waits until the count drops below the new limit.

## Parent-issue batching

Lets one agent run work through several small, related issues. Mark a parent
issue with the configured label; when its assignee runs on the parent, the
run also receives the parent's open child issues as work packages.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PAPERCLIP_ISSUE_BATCH_LABEL` | unset (off) | Label name (case-insensitive) that marks a parent issue as a batch. |
| `PAPERCLIP_ISSUE_BATCH_MAX_CHILDREN` | `20` (max `100`) | Children included per run; the rest wait for a later run on the parent. |
| `PAPERCLIP_ISSUE_BATCH_MAX_DESCRIPTION_CHARS` | `4000` | Child descriptions longer than this are truncated in the prompt (the agent is told to read the child issue for the rest). |

Which children are included:

- Direct children of the parent in the same company (not grandchildren), not
  hidden.
- Status `todo` or `in_progress`. Backlog, review, blocked, done, and
  cancelled children are left alone.
- Unassigned, or assigned to the agent running the parent. Children assigned
  to another agent or to a person are left to them.
- Ordered by issue number.

Leave batched children unassigned. A child assigned to the agent still gets
its own assignment wake and its own run, which defeats the batch.

What the run receives:

- The parent's task prompt gains a "Batched work packages" section with each
  child's id, identifier, title, status, priority, and (in full prompt
  variants) description. Compact resume prompts list the children without
  descriptions. Child text goes through the same secret redaction as the
  parent, and quarantined low-trust bodies are withheld unless the agent runs
  under the low-trust review preset.
- The agent is told to comment on and update each child through the normal
  issue API. Agents already have standard-trust write access to visible issues
  in their company, so no new permission is involved.
- `contextSnapshot.paperclipIssueBatch` records which children were included
  (ids and headline fields only). A recovered run keeps that set.
- If loading the children fails, a warning is logged and the run continues on
  the parent issue alone with the normal single-issue prompt.

Recording:

- An `issue_batch` run event lists the included children when the run starts.
- When the adapter finishes, a second `issue_batch` event and
  `resultJson.issueBatch` record each child's status before and after and how
  many comments the run posted on it. This is best effort: it is skipped if the
  run ends by an exception before completion, and a failure to record it never
  fails the run.

Limitations:

- A label is the only trigger; there is no per-issue field or UI toggle.
- Children are not checked out or locked by the parent run. Another agent can
  still pick up an unassigned child concurrently.
