# Design notes

## The gap this plugin fills

dsh (as of the 2026-06 background-job runtime note) gives an agent three ways to relate to
long-running work, none of which is a monitor:

1. **Wake-on-completion** — an idle owner is woken, under a bounded policy, when a background
   job *finishes*. One notification, at the end.
2. **Pull reads** — `job_output()` returns incremental deltas, optionally blocking with a
   timeout. The agent must spend a turn (or block one) to look.
3. **Passive injection** — `agent.inject({content, source})` appends durable context the *next*
   model request sees. Explicitly not a wake-up.

A monitor is the missing quadrant: **push delivery of incremental output, per event, waking an
idle owner each time.**

## Approach

Reuse the job runtime rather than building a parallel mechanism:

- The `monitor` tool starts a job via `ctx.jobs.start({kind: 'monitor', label, owner, run})`.
- The producer spawns the shell command (or opens the WebSocket) and surfaces line-delimited
  output through `readOutput()`, honoring the standard contract: synchronous `cancel`,
  non-rejecting `done`.
- A delivery loop drains `readOutput()` as output arrives and hands each batch to the owner's
  session as an event notification.

The delivery step is the open question. Candidates, in order of preference:

1. **Upstream extension**: the job runtime grows a per-output wake mode (opt-in per job),
   reusing the same bounded wake policy and completion-listener plumbing it already has for
   completion. This is the clean answer and the thing to propose upstream.
2. **Plugin-side approximation**: `agent.inject()` each event so it lands in the next request,
   plus whatever session-loop API exists (or can be added) to nudge an idle owner. If no nudge
   exists, events pile up silently until something else wakes the agent — correct but latent.

## Operational contract (from the Claude Code Monitor, which this is modeled on)

- Each stdout line / WS text frame is one event; binary frames become a placeholder line.
- Process exit or socket close ends the watch; the exit code / close code is reported.
- Lines arriving within ~200ms batch into a single notification.
- Rate limiting: monitors producing too many events are throttled, then auto-killed; the agent
  is told to re-arm with a tighter filter.
- Required human-readable `label`, carried in every notification, so concurrent monitors are
  distinguishable.
- Default timeout (minutes), `persistent` opt-in for session-length watches; `job_kill` stops
  either.
- The event stream is stdout only; stderr goes to the job's readable output, not to events.

## Open questions

- Does the bounded wake policy expose a hook a plugin can reach, or is (1) strictly an
  upstream change?
- Ownership semantics on session dispose: the runtime stops owned jobs — is that right for
  persistent channel watches, or do those want the (deferred) durable-jobs design?
- Backpressure: when the owner is mid-turn, do events queue into the next request (inject
  semantics) or coalesce?
