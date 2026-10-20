import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button, type ButtonVariant } from "./Button.js";

const VARIANTS: readonly ButtonVariant[] = ["primary", "default", "quiet", "ghost", "danger"];

describe("Button: disabled and busy states", () => {
  it.each(VARIANTS)("a disabled %s button is disabled, keeps its variant class and isn't busy", (variant) => {
    render(
      <Button variant={variant} disabled>
        Save
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toBeDisabled();
    expect(button).toHaveClass("btn", `btn-${variant}`);
    expect(button).not.toHaveAttribute("aria-busy");
  });

  it("a busy button is disabled and marked busy, so it keeps its look while working", () => {
    render(<Button busy>Save</Button>);
    const button = screen.getByRole("button", { name: "Save" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });
});
