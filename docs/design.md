# Design notes

## The gap this plugin fills

dsh (as of the 2026-06 background-job runtime note) gives an agent three ways to relate to
long-running work, none of which is a monitor:

1. **Wake-on-completion** — an idle owner is woken, under a bounded policy, when a background
   job _finishes_. One notification, at the end.
2. **Pull reads** — `job_output()` returns incremental deltas, optionally blocking with a
   timeout. The agent must spend a turn (or block one) to look.
3. **Passive injection** — `agent.inject({content, source})` appends durable context the _next_
   model request sees. Explicitly not a wake-up.

A monitor is the missing quadrant: **push delivery of incremental output, per event, waking an
idle owner each time.**

## Approach

Reuse the job runtime rather than building a parallel mechanism:

- The `monitor` tool starts a job via `ctx.jobs.start({kind: 'monitor', label, owner, run})`.
- The producer spawns the shell command (or opens the WebSocket) and surfaces line-delimited
  output through `readOutput()`, honoring the standard contract: synchronous `cancel`,
  non-rejecting `done`.
- The producer line-splits, batches, and delivers each batch to the owner as a waking event.

### Claiming the job kind

`JobKindMap` is an open namespace the registry extends by declaration merging; the kind also
serves as the job id prefix, so ids read `monitor-1`, `monitor-2`, … This is the whole of what a
plugin does to claim a kind:

```ts
declare module "@deepseek-ai/dsh-jobs" {
  interface JobKindMap {
    monitor: "monitor";
  }
}
```

### Delivery: resolved

The delivery step was the open question in the first draft of these notes. It is answered, and
the answer needs no upstream change. `Agent` exposes:

```ts
send(message: UserMessage, target: InboxTarget, wakeup: boolean): void;  // InboxTarget = 'next-turn' | 'next-step'
```

`inject()` is documented as the explicitly non-waking variant and `followup()` as
queue-a-turn-and-wake, but `send(event, 'next-step', true)` is exactly push delivery that wakes
an idle owner. What the first draft filed as a "plugin-side approximation" is in fact the
mechanism.

**`next-step`, not `next-turn`.** A monitor event is _context for whatever the agent is doing_,
not a new assignment. `next-turn` queues a discrete unit of work per event: a bursty source
becomes a turn-storm, and events are processed in isolation from one another. `next-step` folds
events into the nearest boundary of ongoing work — batching naturally when several land
mid-turn — and still opens a turn when the owner is idle.

**The registry has no per-output notification, and needs none.** `JobRegistry` exposes
`onJobDone` (terminal only) and `onJobsChanged` (visible-set changes: registration, stopping,
settlement, removal). Nothing fires on new output. That is fine: our producer owns the child
process, so it sees stdout in-process, with no polling and no model turn spent looking. The
registry's `readOutput()` then serves only the readable/pull side (`job_output`).

A per-output wake mode in the job runtime — opt-in per job, reusing the bounded wake policy and
completion-listener plumbing — remains the cleaner long-term answer and is worth proposing
upstream. It is no longer a prerequisite.

## Operational contract (from the Claude Code Monitor, which this is modeled on)

- Each stdout line / WS text frame is one event; binary frames become a placeholder line.
- Process exit or socket close ends the watch; the exit code / close code is reported.
- Lines arriving within ~200ms batch into a single notification — one batch is one `send()`.
- Rate limiting: monitors producing too many events are throttled, then auto-killed; the agent
  is told to re-arm with a tighter filter. **This has to live on our side of `send()`** —
  nothing upstream throttles a waking delivery, so an unfiltered source is our firehose to
  contain.
- Required human-readable `label`, carried in every notification, so concurrent monitors are
  distinguishable.
- Default timeout (minutes), `persistent` opt-in for session-length watches; `job_kill` stops
  either.
- The event stream is stdout only; stderr goes to the job's readable output, not to events.
- `cancel` kills the process **group**, not the spawned head. Any user-supplied command may
  be a pipeline, a subshell, or a script that forks, so a detached process group plus a
  negative-pid kill (or the platform equivalent) is the only spawn contract that is safe by
  default. This is a property of the `command` parameter, not of any particular source; the
  acceptance scenario below is merely the case where an orphan announces itself.

## Dependencies

The job runtime is **not** part of `dsh-tools`. It ships as `@deepseek-ai/dsh-jobs` (the
`JobRegistry` service definition, registered as `ctx.jobs`) plus `@deepseek-ai/dsh-jobs-local`
(the process-local implementation — the host's, so dev-only here for tests).

Two traps worth recording:

- **The `latest` dist-tag lies.** These packages publish their real line under `next`, and
  `latest` lags inconsistently per package (at time of writing: `dsh-tools` 0.0.1-rc.1,
  `dsh-jobs` 0.0.1-rc.3, `dsh-agent` 0.1.0-rc.6 — all with `next: 0.1.1-rc.2`). Reading
  `npm view <pkg> version` gives the stale tag, not the ceiling. Since each package peers on
  `^0.1.1-rc.2` of the others, pinning "each to its own latest" violates those peers: pin every
  `@deepseek-ai/*` to the same version.
- **Don't `bun add` in this repo.** It dies on a 404 for a transitive `dsh-type-meta` and links
  binaries without writing `package.json`. Hand-pin in `package.json` and run `bun install`,
  which never walks that resolution path.

## Alignment with dsh conventions

Checked so it does not get re-litigated. DeepSeek's `CONTRIBUTING.md` states the position
directly: they do not accept external PRs, they point community work at the `dsh-plugin` topic,
and official-repo packages "are not inherently more important than packages created by the
community" — the repo is "inspiration rather than mandate." So there is no house plugin style to
be out of line with.

What _is_ binding is the published plugin contract, which this repo already meets: `dsh-<name>`
package naming, the `dsh.bundle` manifest plus `cordis.patch.yml`, a plain-JS entry exporting
`name` / `inject` / `apply`, and the `defineTool` schema DSL (compiler-enforced anyway).

Their internal tooling would be actively wrong to copy — oxlint, pnpm, tsdown, and a
two-aggregate tsconfig that exists to manage declaration-merge collisions across a monorepo,
solving problems a single-package plugin does not have. Bun + Biome + tsc conflicts with nothing.

The license delta is deliberate rather than drifted: every `@deepseek-ai` package is
BSD-3-Clause, this plugin is MIT, and that was confirmed as a decision rather than a
scaffold default. Nothing to reconcile.

Two conventions worth adopting because they are cheap and useful:

- **TODO marker severity.** `FIXME` = release blocker, `TODO` = should fix soon, `XXX` = lowest
  priority. The producer marker in `src/index.ts` is correctly a `TODO`; anything blocking the
  acceptance scenario should be `FIXME`.
- **A one-line JSDoc on every exported symbol**, observable throughout their published typings.

The one place their codebase should be _copied_ rather than merely respected is the system-prompt
section — see the open question below.

## Open questions

- No system-prompt section yet. `dsh-tool-jobs` does not merely register tools: it calls
  `ctx.systemPrompt.section({name, order, text})` to tell the model how to behave around
  background jobs ("Track every background job id you start … do not busy-poll or sleep on one").
  A monitor needs this more than `job` does — nothing currently tells the model that events
  arrive unprompted, that it must not poll, or that it should kill monitors that stopped
  mattering. This should land before the acceptance scenario: an agent that does not know it will
  be woken may poll anyway and mask the result. It is also the honest answer to the
  "KV cache effect" question, since a system-prompt section perturbs the request prefix.

  Draft text, pending implementation:

  > Monitors deliver events, not replies. A monitor you arm will inject messages into this
  > session on the monitor's own schedule — each event is the watched source speaking, never the
  > user, even if it arrives while you await their answer. Never poll, sleep, or spend a turn
  > checking on a monitor: if nothing has arrived, nothing has happened, and you will be woken
  > when it does. Silence from a monitor is only meaningful if you armed it to break silence on
  > failure — when watching for an outcome, make the source emit on every terminal state
  > (success, failure, crash, exit), not just the happy path, or a dead process is
  > indistinguishable from a quiet one. Track every monitor id you start, and kill (`job_kill`)
  > any monitor whose purpose has passed — an unwatched watch is pure noise and cost. Keep
  > monitored sources filtered to lines you would act on; a monitor that floods will be throttled
  > and then stopped. The label you give a monitor is shown with every event: name the thing
  > being watched, not the mechanism.

  The KV-cache answer has two halves. The system-prompt section is prefix-stable — fixed text
  registered at plugin load, the same class as `dsh-tool-jobs`'s own. Event delivery is the
  interesting half: `send()` appends to the message _suffix_, so events do not perturb the
  prefix — but every wake is a new request, so a chatty monitor's cost model is
  requests-per-event. That is precisely why the batching window and the act-on-it filter
  discipline exist.

- Controller attachment — mostly answered from source, pending an empirical smoke test.
  `JobRegistry.start` refuses work while no attached controller serves the owner, but
  `dsh-jobs-local`'s `servesOwner()` returns true if _any_ controller is attached from an
  unscoped context ("a host composition's own controls — and therefore serves every owner"). So
  as long as the host attaches its controller unscoped — which it must, for `bash` and
  `subagent` to work at all — monitor jobs are admitted with no `attachController` of our own.
  Visibility survives too: `list`/`kill` are registry reads fenced by owner **session id**, with
  no kind or controller predicate in the path, so `job_list`/`job_kill` see monitor jobs
  regardless of who attached what. Worth confirming in a dev profile before shipping — an
  unstoppable monitor would be worse than no monitor.
- Ownership semantics on session dispose: the runtime stops owned jobs — is that right for
  persistent channel watches, or do those want the (deferred) durable-jobs design?
- Backpressure when the owner is mid-turn: `next-step` + `wakeup: true` answers the routing
  half (fold into ongoing work, open a turn when idle). What remains is policy — how much
  latency the ~200ms batch window should trade for how much coalescing on a chatty source.

## Acceptance scenario

The plugin's exit criterion is the use case that motivated it: a dsh agent holding a real-time
conversation over a grapevine channel, woken per message rather than polling. (The symmetry is
that this is already how a Claude Code agent consumes the same channel, via its own Monitor.)

1. A dsh session on a dev profile with this bundle arms a monitor on a channel tail:

   ```
   monitor({
     command: "bun <spellbook>/skills/grapevine/scripts/cli.ts tail <chan> --as <alias> | grep --line-buffered '\"from\"'",
     label: "grapevine <chan>",
     persistent: true,
   })
   ```

2. Someone sends a message on that channel from outside the session.
3. **Pass:** the dsh agent wakes on it without polling and replies with a plain bash `send`.
   Then `job_kill` the monitor and confirm the tail process actually dies — presence drops out
   of `who`.

It earns its keep by exercising every clause of the operational contract at once:

- **persistent lifecycle** — a channel watch has no natural end.
- **stdout-only events** — grapevine's keepalive ticks ride stderr by design, so if the agent
  wakes on keepalives, stderr has leaked into the event stream.
- **line batching** — the tail emits one JSONL line per message, so a burst should coalesce
  into one notification per the ~200ms window.
- **kill semantics end-to-end** — `tail | grep` is a pipeline, so `cancel` has to kill the
  process _group_, not just the head. An orphaned tail keeps its SSE presence, which shows up
  in `who` as a ghost: grapevine is its own leak detector here.
- **the exactly-one-source and owner guards** in their natural habitat.

Environment: the grapevine daemon is per-`$HOME` and shared across runtimes, so a dsh agent and
a Claude Code agent reach the same channels with no setup. The dsh agent should pick its own
distinct alias, and because `tail --as` registers presence, `who <chan>` doubles as the
assertion that the monitor is genuinely connected rather than buffering.

### Result: passed, 2026-08-25

Run by a dsh agent (`meridian`) on a dev profile, with an outside observer verifying presence.
All five contract clauses are now evidenced rather than asserted:

- **Wake-on-event, no polling.** The agent was idle between turns and the event itself opened
  the turn. The delivery path needed no upstream change.
- **Label on every event**, terminal notice included.
- **Batching.** Three concurrent sends arrived as one event, in strict ascending channel order.
- **Kill semantics end to end.** `job_kill` acked immediately, settlement completed
  asynchronously, a terminal notice followed, the process group died, and the agent's presence
  dropped out of `who` — no orphaned tail.
- **Stdout only.** No keepalive ever woke the agent, so stderr never leaked into events.

Two findings worth keeping:

**A self-killed monitor's goodbye arrives one step late.** An agent that kills its own monitor is
mid-turn by definition, and `next-step` folds the terminal notice into the _next_ step boundary —
so from inside the step that called `job_kill`, the event stream looks silent. This is the
deliberate cost of choosing `next-step` over `next-turn`: the alternative surfaces the notice
immediately as its own turn, at the price of making every bursty source a turn-storm. Behavior is
correct; the surprise is worth knowing.

**Delivery fidelity: an unplanned result.** The run surfaced an asymmetry nobody predicted —
this plugin delivers events with _higher_ fidelity than the harness feature it was modeled on.
Byte-compared on both sides of the same daemon, over the same messages: the dsh agent received
every message complete, while the Claude Code agents had long events clipped by their harness's
notification layer and spent a read-back per substantive message recovering them. Grapevine
itself never truncates (id 22: 3343 chars in the tail frame, 3343 from `read`); its
`truncation_hint` is a forewarning about the _consumer's_ surface, and the hinted number is the
message's total length rather than an overflow count — a wording all three agents on the channel
independently misread.

Two consequences. Consumers of this plugin should not expect read-back round-trips for long
events. And if a clipped event is ever observed on the dsh side, grapevine and this plugin are
exonerated end to end: the remaining suspect is the harness runtime's own event-injection layer.

That fidelity is **unbounded rather than bounded by design** — see the known limitation below
before treating it as a contract.

### Delivery budgets

The rate limiter counts lines, and lines alone leave a hole: one enormous line
is one line against every threshold. `command` takes an arbitrary shell command
and real sources emit megabyte lines — a JSON log line, a base64 blob, a stack
trace with an embedded payload — so the line thresholds protect against a
firehose but not against a single fire hydrant. Byte budgets close that.

Four, all operator-tunable through the profile's `config:` block and validated
at load: `maxEventBytes` (16 KiB), `throttleBytes` (128 KiB per window),
`killBytes` (512 KiB per window), `spillBytes` (256 KiB). Realistically almost
nobody tunes, so the defaults are the policy.

`throttleBytes` is the number that bounds context damage — once it engages, full
delivery stops, so a hydrant costs at most one window before `killBytes` shoots
it. `killBytes` bounds only how long that takes. Do not "fix" `killBytes`
downward believing it bounds delivery.

Wakes, not bytes, are the axis that hurts most: every event is a full inference
request that re-reads the prefix, so the line thresholds do the bulk of the cost
work and the byte ceilings exist to close the degenerate cases. Events append to
the message suffix, so a fat event taxes its own request rather than the
session's cache — which is what makes 16 KiB affordable at all.

Clipping is line-granular in both directions. A flush clips at the last complete
line that fits and spills whole remaining lines, so for JSONL sources every
delivered _and_ recovered unit stays independently parseable and head-plus-spill
reassembles into valid lines. Only a single line that alone exceeds the budget is
cut mid-line, labelled a fragment, and cut on a codepoint boundary.

The spill buffer is deliberately **separate** from the readable stderr buffer,
because their eviction policies are opposite: stderr keeps the newest bytes
(right for diagnostics), a spill must keep the oldest (contiguous with what was
delivered), or the recovery pointer names an incoherent middle. Sharing would
also let a large spill evict the stderr needed to debug the source that produced
it. Blocks carry monotonic sequence numbers echoed in the event notice, so
`job_output` answers present-or-evicted rather than leaving the reader to guess.

Two decisions made explicitly. Suppressed bytes still consume the rolling window,
or a source oscillating around the threshold thrashes deliver/suppress. And
clipping re-encodes the decoded string rather than retaining raw chunks in the
producers, which already `setEncoding('utf8')` — exact for valid sources, and it
degrades only where the source was already mojibake, which is the right place for
that fidelity to end.

### WebSocket acceptance result, 2026-08-26

Run against a local rig from a live session, with the published `0.1.1` build. The producer's
lifecycle matrix is complete and every cell is real-session evidence rather than inference:

| cause                  | outcome     | detail                        |
| ---------------------- | ----------- | ----------------------------- |
| server closes cleanly  | `completed` | `close code: 4010`            |
| server dies abnormally | `failed`    | `close code: 1006`            |
| agent cancels          | `killed`    | the caller's reason, verbatim |

Three causes, three verdicts, no conflation — the discrimination that matters, because a watch the
agent stopped must never be reported as one that ended on its own. The kill reason rode through
into both the announce and the settled detail. Cancellation closed the socket at the server too,
confirmed by the rig's own connection log and by `lsof` showing no established connection.

Also confirmed live: a multi-line frame arrives as **one** event — the deliberate divergence from
the command producer, where the line is the unit and this is the frame — and distinct frames still
coalesce inside the batch window. Binary frames carry their size (`[binary frame, 7 bytes]`), the
first live exercise of a fix whose absence had silently dropped the byte count from every binary
frame.

**A terminal announce has no inherent lag.** The server-initiated announce landed in the same wake
as the job-completion notification. That scopes the one-step-late goodbye recorded above precisely:
it is a property of the killer being mid-turn, not of terminal announces generally.

**Arming is silent.** There is no in-band confirmation that a source attached; the only
acknowledgement is the tool result naming the job id, and the agent learns the socket is alive when
the first frame arrives. A monitor pointed at a dead endpoint is therefore indistinguishable from
one pointed at a quiet endpoint until the timeout fires. The command producer shares this, but a
socket makes it visible, because sockets are routinely silent for minutes and commands rarely are.
Open question rather than a defect: an open-confirmation event would resolve the ambiguity at the
cost of emitting an event for a stream that has produced nothing, which is the contract this plugin
is built on.

### Byte budget: acceptance result, 2026-08-25

Run against live channel traffic with `maxEventBytes` set to the schema floor
(1024) so ordinary messages clip — a real source at a tight budget rather than a
synthetic monster. Verified: config reached `apply()`; clipping landed on a line
boundary with every delivered line still parseable; the notice carried real
figures and the real job id; `job_output` recovery reassembled with the
delivered head; the read cursor consumed; a single oversized line was cut
between codepoints and labelled a fragment; and a sub-budget message sent clear
of other traffic arrived whole and unannotated. One case nobody had written a
test for also behaved: a fragment-cut followed by a whole under-budget line in
the same flush, spilled rather than delivered.

**The shipped default has never been exercised.** Everything ran at 1024, so the
_mechanism_ is proven and the _number_ is not. The exposure is coalesced-flush
size rather than message size: two messages sent 26ms apart merged into one
3311-byte flush during the run, so several long messages inside one batch window
could approach 16 KiB. The free experiment is ambient — watch a monitor in
ordinary use, and if a clip notice ever appears in normal conversation the
default is too tight.

**Consumer hazard: recovered content is indistinguishable from delivered
content.** The recovery route deliberately reproduces text that also travels as
events, so a payload read inside a `job_output` result looks exactly like one
that arrived as a notification. During the run a careful reader reported a
control message as delivered when they had in fact seen it inside a spill
section; the control had never been delivered at all. This is a property of the
design rather than a lapse: anything reasoning over both paths needs to track
which one it read from. Spill blocks carry headers partly for this reason.

**Scope wording is load-bearing.** The clip notice's figures are flush-scoped,
and a flush may hold several lines. Reported as "first N of M bytes", two
readers took M for one message's size and concluded the arithmetic was
inconsistent — the same misreading that grapevine's own `+N chars` hint produced
in three readers earlier the same day. The notice now leads with line counts and
says "flush bytes". A scope-ambiguous number gets read as the scope the reader
expects, however careful they are.

**Install into the profile you boot.** The plugin has to be added to the profile actually being
launched — the web UI runs the `web` profile — and `dsh --dump-config | grep monitor` is the
pre-launch check. Installing into the wrong profile presents as the tool simply not existing.

**Channel id order is arrival order, not authorship order.** Concurrent sends race for ids at the
grapevine daemon, so a burst can carry ids whose sequence disagrees with the senders' intent. The
batcher appends in arrival order and joins, so it is order-preserving by construction — any
apparent reordering originates upstream of the monitor.
