import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactElement, useState } from "react";
import { describe, expect, it } from "vitest";
import { expectAccessible, selectedLabel } from "../../test/render.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { Select } from "./Select.js";
import { Switch } from "./Switch.js";
import { Tabs } from "./Tabs.js";

const FRUITS = [
  { value: "apple", label: "Apple" },
  { value: "banana", label: "Banana" },
  { value: "cherry", label: "Cherry" },
] as const;

type Fruit = (typeof FRUITS)[number]["value"];

const FruitSelect = (): ReactElement => {
  const [value, setValue] = useState<Fruit>("apple");
  return <Select label="Fruit" options={FRUITS} value={value} onChange={setValue} />;
};

describe("Select (select-only combobox)", () => {
  it("opens with the keyboard, moves with arrows, and chooses with Enter", async () => {
    const user = userEvent.setup();
    const { container } = render(<FruitSelect />);
    const combo = screen.getByRole("combobox", { name: "Fruit" });
    combo.focus();
    await user.keyboard("{ArrowDown}");
    expect(combo).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(combo).toHaveAttribute("aria-expanded", "false");
    expect(selectedLabel(combo)).toBe("Banana");
    await expectAccessible(container);
  });

  it("jumps by typing while closed and closes on Escape", async () => {
    const user = userEvent.setup();
    render(<FruitSelect />);
    const combo = screen.getByRole("combobox", { name: "Fruit" });
    combo.focus();
    await user.keyboard("c");
    expect(selectedLabel(combo)).toBe("Cherry");
    await user.keyboard("{Enter}");
    expect(screen.getByRole("option", { name: /Cherry/ })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});

describe("SegmentedControl, Switch, Tabs", () => {
  it("are keyboard operable and accessible", async () => {
    const user = userEvent.setup();
    const Harness = (): ReactElement => {
      const [mode, setMode] = useState<"a" | "b">("a");
      const [on, setOn] = useState(false);
      const [tab, setTab] = useState<"one" | "two">("one");
      return (
        <main>
          <SegmentedControl
            label="Mode"
            options={[
              { value: "a", label: "A" },
              { value: "b", label: "B" },
            ]}
            value={mode}
            onChange={setMode}
          />
          <Switch label="Sandbox" checked={on} onChange={setOn} />
          <Tabs
            label="Views"
            items={[
              { value: "one", label: "One" },
              { value: "two", label: "Two" },
            ]}
            value={tab}
            onChange={setTab}
          >
            <p>{tab} panel</p>
          </Tabs>
        </main>
      );
    };
    const { container } = render(<Harness />);
    screen.getByRole("radio", { name: "A" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("radio", { name: "B" })).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByRole("switch", { name: "Sandbox" }));
    expect(screen.getByRole("switch", { name: "Sandbox" })).toHaveAttribute("aria-checked", "true");
    screen.getByRole("tab", { name: "One" }).focus();
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("one panel");
    await user.keyboard("{End}");
    expect(screen.getByRole("tabpanel")).toHaveTextContent("two panel");
    await expectAccessible(container);
  });
});
