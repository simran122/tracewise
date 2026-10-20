import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { expectAccessible } from "../../test/render.js";
import type { CommandActions } from "./commands.js";
import { Composer } from "./Composer.js";

const setup = () => {
  const actions: CommandActions = {
    stop: vi.fn(),
    approve: vi.fn(),
    deny: vi.fn(),
    openRca: vi.fn(),
    status: vi.fn(),
    sandbox: vi.fn(),
    mode: vi.fn(),
    fix: vi.fn(),
  };
  const onSend = vi.fn(() => Promise.resolve());
  const view = render(
    <Composer onSend={onSend} actions={actions} busy={false} placeholder="Ask" onUnknownCommand={vi.fn()} />,
  );
  return { actions, onSend, view, input: screen.getByRole("textbox", { name: "Message the Lead" }) };
};

describe("Composer: / command menu", () => {
  it("opens on /, narrows as you type, and runs the picked command with Enter", async () => {
    const { actions, input, view } = setup();
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.type(input, "/");
    expect(screen.getAllByRole("option")).toHaveLength(8);
    await expectAccessible(view.container);

    await userEvent.type(input, "st");
    const options = screen.getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      "/stop [repo]Stop this run, or one repo's agent",
      "/statusShow where the run is",
    ]);
    expect(screen.queryByText("<reason>")).toBeNull();
    expect(input).toHaveAttribute("aria-activedescendant", options[0]?.id);
    await userEvent.keyboard("{ArrowDown}");
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{Enter}");
    expect(actions.status).toHaveBeenCalledOnce();
    expect(input).toHaveValue("");
  });

  it("fills commands that take an argument, closes on Esc, and plain text still sends", async () => {
    const { actions, onSend, input } = setup();
    await userEvent.type(input, "/de");
    await userEvent.keyboard("{Tab}");
    expect(input).toHaveValue("/deny ");
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.type(input, "not on prod{Enter}");
    expect(actions.deny).toHaveBeenCalledWith("not on prod");

    await userEvent.type(input, "/");
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.clear(input);
    await userEvent.type(input, "why is it null?{Enter}");
    expect(onSend).toHaveBeenCalledWith("why is it null?");
  });

  it("closes when you click outside, and opens again when you come back", async () => {
    const { input } = setup();
    await userEvent.type(input, "/");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await userEvent.click(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();
    await userEvent.click(input);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("/stop stops the run; /stop <repo> stops only that repo's agent", async () => {
    const { actions, input } = setup();
    await userEvent.type(input, "/stop{Enter}");
    expect(actions.stop).toHaveBeenLastCalledWith("");
    expect(input).toHaveValue("");
    await userEvent.type(input, "/stop shop-api{Enter}");
    expect(actions.stop).toHaveBeenLastCalledWith("shop-api");
  });

  it("picks with the mouse too", async () => {
    const { actions, input } = setup();
    await userEvent.type(input, "/");
    await userEvent.click(screen.getByRole("option", { name: /\/rca/ }));
    expect(actions.openRca).toHaveBeenCalledOnce();
    expect(input).toHaveFocus();
  });
});

describe("Composer: stopping the Lead's answer", () => {
  const actions = (): CommandActions => ({
    stop: vi.fn(),
    approve: vi.fn(),
    deny: vi.fn(),
    openRca: vi.fn(),
    status: vi.fn(),
    sandbox: vi.fn(),
    mode: vi.fn(),
    fix: vi.fn(),
  });

  it("offers Stop while the Lead answers, and Send again once you type the next message", async () => {
    const onStop = vi.fn();
    const onSend = vi.fn(() => Promise.resolve());
    render(
      <Composer
        onSend={onSend}
        onStop={onStop}
        actions={actions()}
        busy={false}
        placeholder="Ask"
        onUnknownCommand={vi.fn()}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Stop the answer" }));
    expect(onStop).toHaveBeenCalledOnce();

    await userEvent.type(screen.getByRole("textbox", { name: "Message the Lead" }), "and the API?{Enter}");
    expect(onSend).toHaveBeenCalledWith("and the API?");
  });

  it("has no Stop when the Lead isn't answering", () => {
    render(
      <Composer
        onSend={vi.fn()}
        actions={actions()}
        busy={false}
        placeholder="Ask"
        onUnknownCommand={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: "Stop the answer" })).toBeNull();
  });
});

describe("Composer: a message that couldn't be sent", () => {
  it("comes back into the box, so you can send it again", async () => {
    const onSend = vi.fn(() => Promise.reject(new Error("Can't reach Tracewise")));
    render(
      <Composer
        onSend={onSend}
        actions={{
          stop: vi.fn(),
          approve: vi.fn(),
          deny: vi.fn(),
          openRca: vi.fn(),
          status: vi.fn(),
          sandbox: vi.fn(),
          mode: vi.fn(),
          fix: vi.fn(),
        }}
        busy={false}
        placeholder="Ask"
        onUnknownCommand={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "Message the Lead" });
    await userEvent.type(input, "is the fix safe?{Enter}");
    await waitFor(() => {
      expect(input).toHaveValue("is the fix safe?");
    });
  });
});
