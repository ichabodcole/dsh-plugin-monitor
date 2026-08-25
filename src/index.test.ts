import { describe, expect, test } from "bun:test";
import * as plugin from "./index.ts";

describe("plugin entry", () => {
  test("exports the dsh plugin surface", () => {
    expect(plugin.name).toBe("monitor");
    expect(plugin.inject).toEqual(["tools", "jobs"]);
    expect(typeof plugin.apply).toBe("function");
  });

  test("registers the monitor tool on apply", () => {
    const registered: { name: string }[] = [];
    plugin.apply({
      tools: { register: (tool) => registered.push(tool) },
      jobs: { start: async () => ({}) },
    });
    expect(registered.map((t) => t.name)).toEqual(["monitor"]);
  });
});
