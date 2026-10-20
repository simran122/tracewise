import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The shared button styles as written (the web tests run without CSS). */
const ui = readFileSync(new URL("../../../src/web/shared/styles/_ui.scss", import.meta.url), "utf8");
const tokens = readFileSync(new URL("../../../src/web/shared/styles/_tokens.scss", import.meta.url), "utf8");
const BUTTONS = "// ---------- buttons ----------";
const buttons = ui.slice(
  ui.indexOf(BUTTONS),
  ui.indexOf("// ----------", ui.indexOf(BUTTONS) + BUTTONS.length),
);

const rule = (selector: string): string => {
  const start = buttons.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`no rule for ${selector}`);
  return buttons.slice(start, buttons.indexOf("}", start));
};

describe("disabled buttons (every variant)", () => {
  it("are a dashed outline with muted text: no fill, no fade, no filter", () => {
    const disabled = rule('.btn:disabled:not([aria-busy="true"])');
    for (const declaration of [
      "border-style: dashed",
      "border-color: var(--btn-disabled-line)",
      "background: none",
      "color: var(--muted)",
      "opacity: 1",
      "filter: none",
    ])
      expect(disabled).toContain(declaration);
    expect(rule('.btn-ghost:disabled:not([aria-busy="true"])')).toContain("border-color: transparent");
  });

  it("get no hover effect, and busy ones keep their look with a progress cursor", () => {
    expect(buttons.match(/&:hover(?!:not\(:disabled\))/g)).toBeNull();
    expect(rule('.btn[aria-busy="true"]')).toContain("cursor: progress");
  });

  it("have an outline colour in both themes", () => {
    expect(tokens.match(/--btn-disabled-line: #[0-9a-f]{6};/g)).toHaveLength(2);
  });
});
