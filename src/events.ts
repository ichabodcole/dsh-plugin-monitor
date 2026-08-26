import type { Agent } from "@deepseek-ai/dsh-agent";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { clipToBytes, type SpillBuffer } from "./spill.js";

/** Lines arriving within this window collapse into one notification. */
export const DEFAULT_BATCH_WINDOW_MS = 200;

/** Rolling window over which delivered lines are counted for rate limiting. */
export const DEFAULT_RATE_WINDOW_MS = 10_000;

/** Lines per rate window above which a monitor is throttled to periodic summaries. */
export const DEFAULT_THROTTLE_AT = 60;

/** Lines per rate window above which a monitor is stopped outright. */
export const DEFAULT_KILL_AT = 300;

/** Bytes in one delivered event, past which the remainder spills. */
export const DEFAULT_MAX_EVENT_BYTES = 16 * 1024;

/** Bytes per rate window above which a monitor is throttled. */
export const DEFAULT_THROTTLE_BYTES = 128 * 1024;

/** Bytes per rate window above which a monitor is stopped outright. */
export const DEFAULT_KILL_BYTES = 512 * 1024;

/** What the spill sink retained, for the clip notice. */
export interface SpillReport {
  readonly seq: number;
  readonly keptLines: number;
  readonly totalLines: number;
}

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
  /** Bytes per delivered event. Defaults to {@link DEFAULT_MAX_EVENT_BYTES}. */
  readonly maxEventBytes?: number;
  /** Byte throttle threshold. Defaults to {@link DEFAULT_THROTTLE_BYTES}. */
  readonly throttleBytes?: number;
  /** Byte auto-kill threshold. Defaults to {@link DEFAULT_KILL_BYTES}. */
  readonly killBytes?: number;
  /** Job id, for pointing a clip notice at the recovery route. */
  jobRef?(): string | undefined;
  /** Retain lines clipped from an event so `job_output` can recover them. */
  onSpill?(lines: string[]): SpillReport | undefined;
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
  private readonly maxEventBytes: number;
  private readonly throttleBytes: number;
  private readonly killBytes: number;
  private readonly jobRef: () => string | undefined;
  private readonly onSpill: (lines: string[]) => SpillReport | undefined;
  private spill: SpillBuffer | undefined;
  private readonly onAutoKill: (reason: string) => void;

  /** Lines waiting for the batch window to close. */
  private pending: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** Delivery timestamps inside the rolling rate window. */
  private recent: number[] = [];
  /** Byte weights paired with {@link recent}, one per recorded line. */
  private recentBytes: number[] = [];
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
    this.maxEventBytes = options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
    this.throttleBytes = options.throttleBytes ?? DEFAULT_THROTTLE_BYTES;
    this.killBytes = options.killBytes ?? DEFAULT_KILL_BYTES;
    this.jobRef = options.jobRef ?? (() => undefined);
    this.onSpill = options.onSpill ?? ((lines) => this.spill?.add(lines));
    this.onAutoKill = options.onAutoKill;
  }

  /**
   * Point clipped output at a spill buffer. Producers own the buffer because
   * they also own `readOutput`, which is how a consumer recovers it.
   * @param spill - the producer's spill buffer.
   */
  attachSpill(spill: SpillBuffer): void {
    this.spill = spill;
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
    const text = withheld > 0 ? `${line} (${withheld} line(s) withheld while throttled)` : line;
    // Capped, never dropped: a cancel reason is caller-supplied and unbounded,
    // but a terminal fact that never arrives is the silence this whole design
    // exists to prevent.
    this.send(clipToBytes(text, this.maxEventBytes));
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

    const { delivered, notice } = this.applyBudget(lines);
    if (this.admit(lines.length, Buffer.byteLength(lines.join("\n")))) {
      this.send(notice === undefined ? delivered : `${delivered}\n${notice}`);
      return;
    }
    this.suppressed += lines.length;
  }

  /**
   * Fit one flush inside the per-event byte budget.
   *
   * Clips on a line boundary, because a flush is joined LINES and a line is the
   * unit of meaning: cutting mid-JSON delivers parseable lines plus one
   * fragment of garbage a consumer may try to parse. Only a single line that
   * alone exceeds the budget is cut mid-line, and it is labelled a fragment.
   *
   * @param lines - the pending batch, in arrival order.
   * @returns the text to deliver and an optional clip notice.
   */
  private applyBudget(lines: string[]): { delivered: string; notice?: string } {
    const joined = lines.join("\n");
    const totalBytes = Buffer.byteLength(joined);
    if (totalBytes <= this.maxEventBytes) return { delivered: joined };

    const kept: string[] = [];
    let keptBytes = 0;
    for (const line of lines) {
      const size = Buffer.byteLength(line) + (kept.length > 0 ? 1 : 0);
      if (keptBytes + size > this.maxEventBytes) break;
      kept.push(line);
      keptBytes += size;
    }

    let fragment = false;
    if (kept.length === 0) {
      const head = clipToBytes(lines[0], this.maxEventBytes);
      kept.push(head);
      keptBytes = Buffer.byteLength(head);
      fragment = true;
    }

    const remainder = fragment
      ? [lines[0].slice(kept[0].length), ...lines.slice(1)]
      : lines.slice(kept.length);
    const report = this.onSpill(remainder.filter((line) => line !== ""));

    return {
      delivered: kept.join("\n"),
      notice: this.clipNotice(kept.length, lines.length, keptBytes, totalBytes, fragment, report),
    };
  }

  /**
   * State exactly what was delivered and where the rest is.
   *
   * Both figures are FLUSH-scoped, and the wording says so: a batch may hold
   * several lines, and a total that reads as one message's size sends careful
   * readers hunting for a bug in arithmetic that was always correct. Line
   * counts make the scope unmistakable at a glance.
   */
  private clipNotice(
    keptLines: number,
    totalLines: number,
    keptBytes: number,
    totalBytes: number,
    fragment: boolean,
    report?: SpillReport,
  ): string {
    const cut = fragment ? "; last line cut, delivered as a fragment" : "";
    const id = this.jobRef();
    const route =
      report === undefined
        ? "remainder not retained"
        : `remainder in job_output ${id ?? "<job id>"}, spill #${report.seq} ` +
          `(${report.keptLines} of ${report.totalLines} line(s))`;
    return (
      `[monitor clipped: delivered ${keptLines} of ${totalLines} lines, ` +
      `first ${keptBytes} of ${totalBytes} flush bytes${cut}; ${route}]`
    );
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
  private admit(count: number, bytes: number): boolean {
    const now = Date.now();
    const cutoff = now - this.rateWindowMs;
    const keep = this.recent
      .map((at, i) => [at, this.recentBytes[i]] as const)
      .filter(([at]) => at > cutoff);
    this.recent = keep.map(([at]) => at);
    this.recentBytes = keep.map(([, size]) => size);
    // Attempted bytes count even when the batch is suppressed below, or a
    // source oscillating around the threshold thrashes deliver/suppress.
    const perLine = count > 0 ? bytes / count : 0;
    for (let i = 0; i < count; i += 1) {
      this.recent.push(now);
      this.recentBytes.push(perLine);
    }
    const windowBytes = this.recentBytes.reduce((sum, size) => sum + size, 0);

    if (this.recent.length > this.killAt || windowBytes > this.killBytes) {
      this.send(
        `monitor stopped: ${this.label} produced over ${this.killAt} lines in ` +
          `${Math.round(this.rateWindowMs / 1000)}s. Re-arm with a tighter filter.`,
      );
      this.silenced = true;
      this.onAutoKill("rate limit exceeded");
      return false;
    }

    if (this.recent.length > this.throttleAt || windowBytes > this.throttleBytes) {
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
