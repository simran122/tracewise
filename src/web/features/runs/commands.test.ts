import { describe, expect, it } from "vitest";
import { parseInput, slashOptions } from "./commands.js";

describe("parseInput", () => {
  it("treats plain text as a message to the Lead", () => {
    expect(parseInput("  why is it null?  ")).toEqual({ kind: "message", text: "why is it null?" });
  });

  it("parses commands with their argument", () => {
    const parsed = parseInput("/deny not on prod");
    expect(parsed.kind).toBe("command");
    if (parsed.kind === "command") {
      expect(parsed.command.name).toBe("deny");
      expect(parsed.argument).toBe("not on prod");
    }
  });

  it("parses /mode with the mode to switch to", () => {
    const parsed = parseInput("/mode auto");
    expect(parsed.kind === "command" && [parsed.command.name, parsed.argument]).toEqual(["mode", "auto"]);
  });

  it("parses /stop with and without a repo", () => {
    const one = parseInput("/stop shop-api");
    expect(one.kind === "command" && [one.command.name, one.argument]).toEqual(["stop", "shop-api"]);
    const all = parseInput("/stop");
    expect(all.kind === "command" && [all.command.name, all.argument]).toEqual(["stop", ""]);
  });

  it("reports unknown commands instead of sending them", () => {
    expect(parseInput("/nope")).toEqual({ kind: "unknown", name: "nope" });
  });
});

describe("slashOptions", () => {
  const names = (text: string): string[] => slashOptions(text).map((c) => c.name);

  it("lists every command for a bare slash and narrows by prefix while the name is typed", () => {
    expect(names("/")).toEqual(["sandbox", "mode", "stop", "approve", "deny", "fix", "rca", "status"]);
    expect(names("/st")).toEqual(["stop", "status"]);
    expect(names("/DE")).toEqual(["deny"]);
  });

  it("closes once a space follows, for plain text, and when nothing matches", () => {
    expect(names("/deny ")).toEqual([]);
    expect(names("why /st")).toEqual([]);
    expect(names("/zzz")).toEqual([]);
  });
});
