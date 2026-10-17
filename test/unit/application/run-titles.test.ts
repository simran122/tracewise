import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { RunTitleWriter } from "../../../src/server/application/run-titles.js";
import { type RunEvent, RunTitled } from "../../../src/server/domain/run/run-events.js";
import { FixedClock, silentLogger } from "../../support/fakes.js";

const LONG =
  "Checkout page crashes with Cannot read properties of null (reading 'toFixed') when the cart has a free item";

const writer = (answer: () => Promise<unknown>) => {
  const prompts: string[] = [];
  const titles: [string, string][] = [];
  const events: RunEvent[] = [];
  const titleWriter = new RunTitleWriter(
    {
      ask: async <TValue>(_runId: string, prompt: string, schema: z.ZodType<TValue>): Promise<TValue> => {
        prompts.push(prompt);
        return schema.parse(await answer());
      },
    },
    { setTitle: (runId, title) => titles.push([runId, title]) },
    { publish: (event) => events.push(event) },
    new FixedClock(),
    silentLogger(),
  );
  return { titleWriter, prompts, titles, events };
};

describe("RunTitleWriter", () => {
  it("asks for a title of a long report, fenced as data, then saves and announces it", async () => {
    const { titleWriter, prompts, titles, events } = writer(() =>
      Promise.resolve({ title: "Checkout crashes on toFixed with a free item" }),
    );
    await titleWriter.write("run-1", LONG);
    expect(prompts[0]).toContain(`<report>\n${LONG}\n</report>`);
    expect(titles).toEqual([["run-1", "Checkout crashes on toFixed with a free item"]]);
    expect(events).toHaveLength(1);
    expect(events[0]).toBeInstanceOf(RunTitled);
    expect((events[0] as RunTitled).title).toBe("Checkout crashes on toFixed with a free item");
  });

  it("doesn't spend a session on a report that already reads as a title", async () => {
    const { titleWriter, prompts } = writer(() => Promise.resolve({ title: "x" }));
    await titleWriter.write("run-1", "  Cart crashes on null.toFixed  ");
    expect(prompts).toEqual([]);
  });

  it("keeps the report's first line when Claude fails or answers out of shape", async () => {
    for (const answer of [
      () => Promise.reject(new Error("Claude Code: Not logged in")),
      () => Promise.resolve({ title: "x".repeat(200) }),
    ]) {
      const { titleWriter, titles, events } = writer(answer);
      await expect(titleWriter.write("run-1", LONG)).resolves.toBeUndefined();
      expect(titles).toEqual([]);
      expect(events).toEqual([]);
    }
  });
});
