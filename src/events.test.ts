import { describe, expect, test } from "bun:test";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import { EventDelivery } from "./events.ts";

interface Sent {
  message: UserMessage;
  target: string;
  wakeup: boolean;
}

function recorder() {
  const sent: Sent[] = [];
  const agent = {
    id: "session-1",
    send: (message: UserMessage, target: string, wakeup: boolean) =>
      sent.push({ message, target, wakeup }),
  } as unknown as Agent;
  const texts = () =>
    sent.map((s) => s.message.content.map((block) => ("text" in block ? block.text : "")).join(""));
  return { sent, agent, texts };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("EventDelivery", () => {
  test("wakes the owner at the next step boundary", async () => {
    const { sent, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "app",
      batchWindowMs: 5,
      onAutoKill: () => {},
    });

    delivery.push("hello");
    await sleep(20);

    expect(sent).toHaveLength(1);
    expect(sent[0].target).toBe("next-step");
    expect(sent[0].wakeup).toBe(true);
  });

  test("carries the label on every event so concurrent monitors stay distinct", async () => {
    const { texts, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "deploys",
      batchWindowMs: 5,
      onAutoKill: () => {},
    });

    delivery.push("line");
    await sleep(20);

    expect(texts()[0]).toMatch(/^\[monitor: deploys\]/);
  });

  test("collapses a burst inside the window into one notification", async () => {
    const { sent, texts, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "app",
      batchWindowMs: 20,
      onAutoKill: () => {},
    });

    delivery.push("one");
    delivery.push("two");
    delivery.push("three");
    await sleep(40);

    expect(sent).toHaveLength(1);
    expect(texts()[0]).toContain("one\ntwo\nthree");
  });

  test("announce bypasses batching so terminal facts are never withheld", () => {
    const { texts, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "app",
      batchWindowMs: 10_000,
      onAutoKill: () => {},
    });

    delivery.push("buffered");
    delivery.announce("monitor ended (exit code: 1)");

    // The pending batch flushes ahead of the announcement, in order.
    expect(texts()).toHaveLength(2);
    expect(texts()[0]).toContain("buffered");
    expect(texts()[1]).toContain("exit code: 1");
  });

  test("throttles a flood, then reports what it withheld on recovery", async () => {
    const { texts, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "chatty",
      batchWindowMs: 1,
      rateWindowMs: 40,
      throttleAt: 5,
      killAt: 1000,
      onAutoKill: () => {},
    });

    for (let i = 0; i < 8; i += 1) {
      delivery.push(`line ${i}`);
      delivery.flush();
    }
    expect(texts().some((t) => t.includes("throttled"))).toBe(true);

    // Let the rate window drain, then deliver again.
    await sleep(60);
    delivery.push("after");
    delivery.flush();

    expect(texts().some((t) => t.includes("withheld"))).toBe(true);
  });

  test("stops a firehose and tells the agent to re-arm", () => {
    const { texts, agent } = recorder();
    const kills: string[] = [];
    const delivery = new EventDelivery(agent, {
      label: "firehose",
      batchWindowMs: 1,
      rateWindowMs: 10_000,
      throttleAt: 2,
      killAt: 4,
      onAutoKill: (reason) => kills.push(reason),
    });

    for (let i = 0; i < 10; i += 1) {
      delivery.push(`line ${i}`);
      delivery.flush();
    }

    expect(kills).toHaveLength(1);
    expect(texts().some((t) => t.includes("Re-arm with a tighter filter"))).toBe(true);
  });

  test("delivers nothing after close", async () => {
    const { sent, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "app",
      batchWindowMs: 5,
      onAutoKill: () => {},
    });

    delivery.push("dropped");
    delivery.close();
    delivery.push("also dropped");
    await sleep(20);

    expect(sent).toHaveLength(0);
  });
});

describe("EventDelivery terminal reporting", () => {
  // A watch that ends while throttled must not discard what it withheld —
  // that is the throttle becoming a silent drop at the worst possible moment.
  test("reports withheld lines in the terminal announcement", () => {
    const { texts, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "chatty",
      batchWindowMs: 1,
      rateWindowMs: 10_000,
      throttleAt: 2,
      killAt: 1000,
      onAutoKill: () => {},
    });

    for (let i = 0; i < 6; i += 1) {
      delivery.push(`line ${i}`);
      delivery.flush();
    }
    delivery.announce("monitor ended (exit code: 0)");

    const last = texts()[texts().length - 1];
    expect(last).toContain("monitor ended");
    expect(last).toMatch(/withheld/);
  });

  // After an auto-kill the producer still has a terminal fact to report; the
  // stop must silence batches without gagging the announcement.
  test("still announces after an auto-kill silences batching", () => {
    const { texts, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "firehose",
      batchWindowMs: 1,
      rateWindowMs: 10_000,
      throttleAt: 2,
      killAt: 4,
      onAutoKill: () => {},
    });

    for (let i = 0; i < 10; i += 1) {
      delivery.push(`line ${i}`);
      delivery.flush();
    }
    delivery.announce("monitor stopped: rate limit exceeded");

    expect(texts()[texts().length - 1]).toContain("rate limit exceeded");
  });
});

describe("EventDelivery byte budget", () => {
  function budgeted(overrides: Record<string, unknown> = {}) {
    const { sent, agent, texts } = recorder();
    const spilled: string[][] = [];
    const delivery = new EventDelivery(agent, {
      label: "budget",
      batchWindowMs: 1,
      maxEventBytes: 20,
      onSpill: (lines: string[]) => {
        spilled.push(lines);
        return { seq: spilled.length, keptLines: lines.length, totalLines: lines.length };
      },
      onAutoKill: () => {},
      ...overrides,
    });
    return { sent, texts, spilled, delivery };
  }

  // Clipping mid-line would hand a JSONL consumer parseable lines plus one
  // fragment of garbage, so the cut lands on a line boundary.
  test("clips at the last whole line that fits", () => {
    const { texts, spilled, delivery } = budgeted();

    delivery.push("aaaa");
    delivery.push("bbbb");
    delivery.push("cccccccccccccccccccc");
    delivery.flush();

    expect(texts()[0]).toContain("aaaa\nbbbb");
    expect(texts()[0]).not.toContain("cccc");
    expect(spilled[0]).toEqual(["cccccccccccccccccccc"]);
  });

  test("names the spill and its byte counts so a reader can price the call", () => {
    const { texts, delivery } = budgeted();

    delivery.push("aaaa");
    delivery.push("cccccccccccccccccccc");
    delivery.flush();

    expect(texts()[0]).toMatch(/job_output/);
    expect(texts()[0]).toMatch(/spill #1/);
  });

  test("cuts a single oversized line and marks it a fragment", () => {
    const { texts, spilled, delivery } = budgeted();

    delivery.push("x".repeat(50));
    delivery.flush();

    expect(texts()[0]).toContain("fragment");
    expect(spilled).toHaveLength(1);
  });

  test("delivers a flush that fits untouched", () => {
    const { texts, spilled, delivery } = budgeted();

    delivery.push("small");
    delivery.flush();

    expect(texts()[0]).toContain("small");
    expect(texts()[0]).not.toMatch(/job_output/);
    expect(spilled).toHaveLength(0);
  });

  test("caps an announcement without ever suppressing it", () => {
    const { texts, delivery } = budgeted();

    delivery.announce("y".repeat(100));

    expect(texts()).toHaveLength(1);
    expect(Buffer.byteLength(texts()[0])).toBeLessThan(200);
  });

  // Otherwise a source oscillating around the threshold thrashes
  // deliver/suppress every window.
  test("counts suppressed bytes against the rolling window", () => {
    const { texts, delivery } = budgeted({ throttleBytes: 30, killBytes: 1e9, maxEventBytes: 1e6 });

    delivery.push("a".repeat(25));
    delivery.flush();
    delivery.push("b".repeat(25));
    delivery.flush();
    delivery.push("c".repeat(25));
    delivery.flush();

    expect(texts().some((t) => t.includes("throttled"))).toBe(true);
  });

  test("stops a monitor that exceeds the kill byte budget", () => {
    const kills: string[] = [];
    const { delivery } = budgeted({
      throttleBytes: 20,
      killBytes: 60,
      maxEventBytes: 1e6,
      onAutoKill: (r: string) => kills.push(r),
    });

    for (let i = 0; i < 5; i += 1) {
      delivery.push("z".repeat(30));
      delivery.flush();
    }

    expect(kills).toHaveLength(1);
  });
});

describe("clip notice scope", () => {
  // Two separate scope misreadings in one day — grapevine's "+N chars" hint and
  // this notice — both because a flush-scoped total reads as a per-message one.
  // Line counts and the word "flush" make the scope unmistakable.
  test("states line counts and marks the byte total as flush-scoped", () => {
    const { texts, agent } = recorder();
    const delivery = new EventDelivery(agent, {
      label: "scope",
      batchWindowMs: 1,
      maxEventBytes: 20,
      jobRef: () => "monitor-1",
      onAutoKill: () => {},
      onSpill: () => ({ seq: 1, keptLines: 2, totalLines: 2 }),
    });

    delivery.push("aaaa");
    delivery.push("bbbbbbbbbbbbbbbbbbbb");
    delivery.push("cccccccccccccccccccc");
    delivery.flush();

    const notice = texts()[0];
    expect(notice).toContain("delivered 1 of 3 lines");
    expect(notice).toContain("flush bytes");
  });
});
