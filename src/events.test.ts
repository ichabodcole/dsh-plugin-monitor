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
