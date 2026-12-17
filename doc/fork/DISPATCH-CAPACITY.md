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
  windows whose reset time has passed, and database read errors never block a
  run. The provider still enforces its own limit, and the existing
  provider-limit wait handles a real refusal.
- **Exemptions** match the existing provider-limit wait: manual runs, resumed
  admitted runs, conversation turns, and AI connection pool routing always start.

Account grouping:

- Agents bound to the same AI connection (`runtimeConfig.aiConnection` with
  mode `shared` or `delegated`) share one account: the gate takes the fullest
  fresh window reported by any of them.
- Agents without a binding are gated individually unless
  `PAPERCLIP_USAGE_GATE_SHARE_UNBOUND_LOGINS=true`. Paperclip cannot prove from
  stored config that two unbound agents use the same login (an agent can carry
  its own credential in its environment), so sharing is an operator choice.
- Grouping never crosses companies. Two companies on one host that share a CLI
  login are gated separately.
- Agents whose harness has no reported windows (anything other than Claude and
  Codex harnesses today) are never held.
