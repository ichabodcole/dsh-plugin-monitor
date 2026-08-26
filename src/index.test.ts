import { describe, expect, test } from "bun:test";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { JobId, JobStart } from "@deepseek-ai/dsh-jobs";
import type { ToolDefinition, ToolRunContext } from "@deepseek-ai/dsh-tools";
import * as plugin from "./index.ts";

/** The owning agent, reduced to the surface `monitor` actually reads. */
function stubAgent(): Agent {
  return { id: "session-1", send: () => {} } as unknown as Agent;
}

interface Section {
  name: string;
  order: number;
  text: string;
}

/**
 * A context stub over the three services the plugin injects. `jobs.start`
 * mirrors the real contract: synchronous, returning a `<kind>-N` id. Tests that
 * want a live child call `run()` themselves, as the registry would.
 */
function harness() {
  const registered: ToolDefinition[] = [];
  const started: JobStart[] = [];
  const sections: Section[] = [];

  const ctx = {
    systemPrompt: {
      section(section: Section) {
        sections.push(section);
      },
    },
    tools: {
      register(definition: ToolDefinition) {
        registered.push(definition);
        return () => {};
      },
    },
    jobs: {
      start(spec: JobStart): JobId {
        started.push(spec);
        return `monitor-${started.length}` as JobId;
      },
    },
  } as unknown as Context;

  plugin.apply(ctx);
  const monitor = registered.find((t) => t.name === "monitor");
  if (monitor === undefined) throw new Error("monitor tool was not registered");
  return { registered, started, sections, monitor };
}

/** Execution context carrying only the caller identity `monitor` reads. */
function execution(owner: Agent | undefined): ToolRunContext {
  return {
    callId: "call-1",
    name: "monitor",
    arguments: {},
    agent: owner,
    signal: new AbortController().signal,
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

describe("plugin entry", () => {
  test("exports the dsh plugin surface", () => {
    expect(plugin.name).toBe("monitor");
    expect(plugin.inject).toEqual(["tools", "jobs", "systemPrompt"]);
    expect(typeof plugin.apply).toBe("function");
  });

  test("registers the monitor tool on apply", () => {
    const { registered } = harness();
    expect(registered.map((t) => t.name)).toEqual(["monitor"]);
  });

  // Without this the model is never told that events arrive unprompted, and
  // tends to poll a monitor it could simply wait on.
  test("registers guidance telling the model not to poll", () => {
    const { sections } = harness();
    expect(sections).toHaveLength(1);
    expect(sections[0].name).toBe("tool:monitor");
    expect(sections[0].text).toMatch(/Never poll/);
    expect(sections[0].text).toMatch(/events, not replies/i);
  });
});

describe("monitor tool", () => {
  test("starts a monitor-kind job owned by the calling agent", async () => {
    const { started, monitor } = harness();
    const owner = stubAgent();

    const result = await monitor.execute(
      { command: "tail -f app.log", label: "app errors" },
      execution(owner),
    );

    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ kind: "monitor", label: "app errors", owner });
    expect(result).toMatch(/^monitor armed: monitor-1/);
  });

  test("reports the job id and how to stop it", async () => {
    const { monitor } = harness();
    const result = await monitor.execute({ command: "true", label: "x" }, execution(stubAgent()));
    expect(result).toMatch(/job_kill monitor-1/);
  });

  test("defaults to a timeout and opts into persistence explicitly", async () => {
    const { monitor } = harness();

    const bounded = await monitor.execute(
      { command: "true", label: "bounded" },
      execution(stubAgent()),
    );
    expect(bounded).toMatch(/timeout 300s/);

    const forever = await monitor.execute(
      { command: "true", label: "forever", persistent: true },
      execution(stubAgent()),
    );
    expect(forever).toMatch(/persistent/);
  });

  test("accepts a WebSocket source", async () => {
    const { started, monitor } = harness();
    await monitor.execute(
      { ws_url: "wss://example.test/stream", label: "deploys" },
      execution(stubAgent()),
    );
    expect(started[0]).toMatchObject({ kind: "monitor", label: "deploys" });
  });

  test("refuses a call naming both a command and a WebSocket", async () => {
    const { started, monitor } = harness();

    await expect(
      monitor.execute(
        { command: "true", ws_url: "wss://example.test", label: "both" },
        execution(stubAgent()),
      ),
    ).rejects.toThrow(/exactly one/);
    expect(started).toHaveLength(0);
  });

  test("refuses a call naming neither source", async () => {
    const { started, monitor } = harness();

    await expect(monitor.execute({ label: "neither" }, execution(stubAgent()))).rejects.toThrow(
      /exactly one/,
    );
    expect(started).toHaveLength(0);
  });

  // Events are delivered by waking the owner; without one there is nobody to wake.
  test("refuses a call with no owning agent", async () => {
    const { started, monitor } = harness();

    await expect(
      monitor.execute({ command: "true", label: "ownerless" }, execution(undefined)),
    ).rejects.toThrow(/owning agent/);
    expect(started).toHaveLength(0);
  });

  // A throwing starter must leave nothing registered, so invalid sources are
  // rejected inside run() rather than after the job exists.
  test("rejects an invalid ws_url from inside the producer", async () => {
    const { started, monitor } = harness();
    await monitor.execute(
      { ws_url: "http://example.test", label: "wrong scheme" },
      execution(stubAgent()),
    );

    expect(() => started[0].run()).toThrow(/ws: or wss:/);
  });

  test("rejects an empty command from inside the producer", async () => {
    const { started, monitor } = harness();
    await monitor.execute({ command: "   ", label: "empty" }, execution(stubAgent()));

    expect(() => started[0].run()).toThrow(/non-empty command/);
  });
});

describe("plugin config", () => {
  test("exports a schemastery schema, not a plain object", () => {
    // dsh validates config against this at load; a plain object does not
    // implement the Standard Schema interface and would fail there.
    expect(typeof plugin.Config).toBe("function");
  });

  test("supplies the documented defaults", () => {
    const resolved = plugin.Config(undefined);

    expect(resolved.maxEventBytes).toBe(16 * 1024);
    expect(resolved.throttleBytes).toBe(128 * 1024);
    expect(resolved.killBytes).toBe(512 * 1024);
    expect(resolved.spillBytes).toBe(256 * 1024);
  });

  test("accepts an operator override", () => {
    expect(plugin.Config({ maxEventBytes: 32768 }).maxEventBytes).toBe(32768);
  });

  // Validation at load means a typo kills the boot, not the first event.
  test("rejects a nonsensical budget", () => {
    expect(() => plugin.Config({ maxEventBytes: 0 })).toThrow();
  });
});
