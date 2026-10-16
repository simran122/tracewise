import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { describe, expect, it } from "vitest";
import { expectAccessible } from "../../test/render.js";
import { TagInput } from "./TagInput.js";

const Harness = (): ReactElement => {
  const [values, setValues] = useState<string[]>(["email"]);
  return (
    <TagInput label="Fields to mask" values={values} onChange={setValues} hint="Enter or comma adds one." />
  );
};

describe("TagInput", () => {
  it("adds with Enter or comma, ignores duplicates, removes with Backspace or the tag's button", async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);
    await expectAccessible(container);
    const input = screen.getByLabelText("Fields to mask");

    await user.type(input, "address{Enter}user.phone,email,");
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "email",
      "address",
      "user.phone",
    ]);

    await user.click(screen.getByRole("button", { name: "Remove address" }));
    expect(screen.queryByText("address")).not.toBeInTheDocument();
    await user.type(input, "{Backspace}");
    expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(["email"]);
  });
});
