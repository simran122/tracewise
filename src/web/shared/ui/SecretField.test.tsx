import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { describe, expect, it } from "vitest";
import { expectAccessible } from "../../test/render.js";
import { SecretField } from "./SecretField.js";

/** Mimics the server: remembers only *that* a value was saved, never the value. */
const Harness = ({ log }: { readonly log: string[] }): ReactElement => {
  const [savedAt, setSavedAt] = useState<string | null>(null);
  return (
    <SecretField
      key={savedAt ?? "none"}
      label="Connection string"
      placeholder="postgres://…"
      saved={savedAt !== null}
      updatedAt={savedAt}
      onSave={(value) => {
        log.push(value);
        setSavedAt(new Date().toISOString());
        return Promise.resolve();
      }}
      onClear={() => {
        log.push("<cleared>");
        setSavedAt(null);
        return Promise.resolve();
      }}
    />
  );
};

describe("SecretField", () => {
  it("saves a value, then shows only that it's saved; replace and clear work", async () => {
    const user = userEvent.setup();
    const log: string[] = [];
    const { container } = render(<Harness log={log} />);
    await expectAccessible(container);
    const input = screen.getByLabelText("Connection string");
    // Not a password field (or masked like one): password managers mustn't offer to save API keys.
    expect(input).not.toHaveAttribute("type", "password");

    await user.type(input, "postgres://app:s3cret@db/shop");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(log).toEqual(["postgres://app:s3cret@db/shop"]);
    expect(await screen.findByText(/Saved/)).toBeInTheDocument();
    expect(container.innerHTML).not.toContain("s3cret");

    await user.click(screen.getByRole("button", { name: "Replace" }));
    expect(screen.getByLabelText("Connection string")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(log).toEqual(["postgres://app:s3cret@db/shop", "<cleared>"]);
    expect(screen.getByLabelText("Connection string")).toHaveValue("");
  });
});
