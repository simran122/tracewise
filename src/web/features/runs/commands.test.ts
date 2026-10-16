import { describe, expect, it } from "vitest";
import { parseInput } from "./commands.js";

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

  it("reports unknown commands instead of sending them", () => {
    expect(parseInput("/nope")).toEqual({ kind: "unknown", name: "nope" });
  });
});
