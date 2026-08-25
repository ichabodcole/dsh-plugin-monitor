import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

/** Lines arriving within this window collapse into one notification. */
export const DEFAULT_BATCH_WINDOW_MS = 200;

/** Rolling window over which delivered lines are counted for rate limiting. */
export const DEFAULT_RATE_WINDOW_MS = 10_000;

/** Lines per rate window above which a monitor is throttled to periodic summaries. */
export const DEFAULT_THROTTLE_AT = 60;

/** Lines per rate window above which a monitor is stopped outright. */
export const DEFAULT_KILL_AT = 300;

/** Tuning for {@link EventDelivery}; every field has a documented default. */
export interface DeliveryOptions {
  /** Human-readable monitor label, carried in every notification. */
  readonly label: string;
  /** Collapse window for bursts. Defaults to {@link DEFAULT_BATCH_WINDOW_MS}. */
  readonly batchWindowMs?: number;
  /** Rolling rate-limit window. Defaults to {@link DEFAULT_RATE_WINDOW_MS}. */
  readonly rateWindowMs?: number;
  /** Throttle threshold. Defaults to {@link DEFAULT_THROTTLE_AT}. */
  readonly throttleAt?: number;
  /** Auto-kill threshold. Defaults to {@link DEFAULT_KILL_AT}. */
  readonly killAt?: number;
  /**
   * Stop the watch. Invoked when the kill threshold is crossed, after the
   * explanatory event has been delivered.
   */
  onAutoKill(reason: string): void;
}

/**
 * Batches a monitor's output lines and delivers each batch to the owning agent
 * as a waking event.
 *
 * Delivery is `agent.send(message, 'next-step', true)`: a monitor event is
 * context for whatever the owner is already doing, not a new assignment, so it
 * folds into the nearest step boundary — and still opens a turn when the owner
 * is idle. See docs/design.md.
 *
 * Nothing upstream throttles a waking delivery, so the rate limit lives here: a
 * monitor that exceeds `throttleAt` lines per window stops delivering
 * individual lines and reports counts instead; one that exceeds `killAt` is
 * stopped, with a final event telling the agent to re-arm with a tighter filter.
 */
export class EventDelivery {
  private readonly agent: Agent;
  private readonly label: string;
  private readonly batchWindowMs: number;
  private readonly rateWindowMs: number;
  private readonly throttleAt: number;
  private readonly killAt: number;
  private readonly onAutoKill: (reason: string) => void;

  /** Lines waiting for the batch window to close. */
  private pending: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Delivery timestamps inside the rolling rate window. */
  private recent: number[] = [];
  /** Lines withheld since throttling began. */
  private suppressed = 0;
  private throttled = false;
  /** Set when the kill threshold is crossed: batches stop, announcements do not. */
  private silenced = false;
  private closed = false;

  constructor(agent: Agent, options: DeliveryOptions) {
    this.agent = agent;
    this.label = options.label;
    this.batchWindowMs = options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
    this.rateWindowMs = options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS;
    this.throttleAt = options.throttleAt ?? DEFAULT_THROTTLE_AT;
    this.killAt = options.killAt ?? DEFAULT_KILL_AT;
    this.onAutoKill = options.onAutoKill;
  }

  /** Queue one output line for delivery at the end of the batch window. */
  push(line: string): void {
    if (this.closed) return;
    if (this.silenced) {
      this.suppressed += 1;
      return;
    }
    this.pending.push(line);
    if (this.timer === undefined) {
      this.timer = setTimeout(() => this.flush(), this.batchWindowMs);
    }
  }

  /**
   * Deliver one line immediately, bypassing both the batch window and the rate
   * limit. Reserved for terminal facts — exit codes, socket closes, spawn
   * failures — which must never be withheld: a monitor that dies silently is
   * indistinguishable from one that is merely quiet.
   *
   * A terminal announcement also carries any lines still withheld by the
   * throttle. Otherwise a watch that ends while throttled would discard them at
   * exactly the moment it is telling its last truth.
   */
  announce(line: string): void {
    if (this.closed) return;
    this.flush();
    const withheld = this.suppressed;
    this.suppressed = 0;
    this.send(withheld > 0 ? `${line} (${withheld} line(s) withheld while throttled)` : line);
  }

  /** Deliver whatever is pending now, closing the current batch window early. */
  flush(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pending.length === 0) return;

    const lines = this.pending;
    this.pending = [];

    if (this.closed || this.silenced) {
      this.suppressed += lines.length;
      return;
    }

    if (this.admit(lines.length)) {
      this.send(lines.join("\n"));
      return;
    }
    this.suppressed += lines.length;
  }

  /** Stop delivering. Pending lines are dropped; the watch is over. */
  close(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = [];
    this.closed = true;
  }

  /**
   * Record `count` lines against the rolling window and decide their fate.
   * @returns whether this batch may be delivered in full.
   */
  private admit(count: number): boolean {
    const now = Date.now();
    const cutoff = now - this.rateWindowMs;
    this.recent = this.recent.filter((at) => at > cutoff);
    for (let i = 0; i < count; i += 1) this.recent.push(now);

    if (this.recent.length > this.killAt) {
      this.send(
        `monitor stopped: ${this.label} produced over ${this.killAt} lines in ` +
          `${Math.round(this.rateWindowMs / 1000)}s. Re-arm with a tighter filter.`,
      );
      this.silenced = true;
      this.onAutoKill("rate limit exceeded");
      return false;
    }

    if (this.recent.length > this.throttleAt) {
      if (!this.throttled) {
        this.throttled = true;
        this.send(
          `monitor throttled: ${this.label} is producing too many lines; reporting counts only.`,
        );
      }
      return false;
    }

    // Recovered: report what was withheld rather than letting it vanish.
    if (this.throttled) {
      this.throttled = false;
      const withheld = this.suppressed;
      this.suppressed = 0;
      if (withheld > 0) {
        this.send(`monitor resumed: ${this.label} withheld ${withheld} line(s) while throttled.`);
      }
    }
    return true;
  }

  /** Wake the owner with one event, labelled so concurrent monitors stay distinct. */
  private send(text: string): void {
    this.agent.send(
      createUserMessage({
        content: [{ type: "text", text: `[monitor: ${this.label}]\n${text}` }],
        source: { kind: "plugin", plugin: "monitor", form: "relay" },
      }),
      "next-step",
      true,
    );
  }
}
