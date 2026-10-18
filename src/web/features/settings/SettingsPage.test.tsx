import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import type { ClaudeStatus } from "../../../shared/schemas/claude.js";
import { server } from "../../test/msw.js";
import { expectAccessible, renderWithQuery, selectedLabel } from "../../test/render.js";
import { SettingsPage } from "./SettingsPage.js";

const SETTINGS: AppSettings = {
  defaultModel: "opus",
  defaultMode: "manual",
  effort: null,
  chatEffort: "low",
  chatModel: "sonnet",
  sandboxByDefault: false,
  skillSources: ["anthropics/skills"],
  timeZone: "Asia/Kolkata",
  browser: "chrome",
};

const signedIn: ClaudeStatus = {
  state: "connected",
  message: "Signed in with your Claude subscription.",
  email: "you@example.com",
  plan: "team",
  checkedAt: "2026-10-17T10:00:00.000Z",
};

const shown = (name: string): string => selectedLabel(screen.getByRole("combobox", { name }));

describe("SettingsPage", () => {
  /** The settings API: GETs answer with SETTINGS; each PUT is recorded in `saved` and echoed back. */
  const serve = (): unknown[] => {
    const saved: unknown[] = [];
    server.use(
      http.get("/api/settings", () => HttpResponse.json(SETTINGS)),
      http.get("/api/ssh-keys", () => HttpResponse.json([])),
      http.get("/api/claude", () => HttpResponse.json(signedIn)),
      http.get("/api/auth/state", () =>
        HttpResponse.json({
          setupRequired: false,
          passkeySignIn: false,
          user: { username: "simran", passkeys: [] },
        }),
      ),
      http.put("/api/settings", async ({ request }) => {
        const body = await request.json();
        saved.push(body);
        return HttpResponse.json(body as AppSettings);
      }),
    );
    return saved;
  };

  it("loads your settings and passes the accessibility checks", async () => {
    serve();
    const { container } = renderWithQuery(<SettingsPage />);
    const defaultModel = within(await screen.findByRole("radiogroup", { name: "Default model" }));
    expect(defaultModel.getByRole("radio", { name: "Opus" })).toHaveAttribute("aria-checked", "true");
    expect(await screen.findByText("Signed in as simran")).toBeInTheDocument();
    expect(shown("Time zone")).toBe("Asia/Kolkata");
    await expectAccessible(container);
  });

  it("saves a change immediately and confirms it on that row", async () => {
    const saved = serve();
    renderWithQuery(<SettingsPage />);
    const defaultModel = within(await screen.findByRole("radiogroup", { name: "Default model" }));
    await userEvent.click(defaultModel.getByRole("radio", { name: "Sonnet" }));
    await expect.poll(() => saved).toEqual([{ ...SETTINGS, defaultModel: "sonnet" }]);
    // Confirmation shows inline on the changed row, not as a pop-up.
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(screen.getAllByText("Saved")).toHaveLength(1);
    await userEvent.click(screen.getByRole("switch", { name: /sandbox/i }));
    await expect.poll(() => saved.length).toBe(2);
  });

  it("saves the model effort: Default leaves it to the CLI, a level is saved as-is", async () => {
    const saved = serve();
    renderWithQuery(<SettingsPage />);
    await screen.findByRole("radiogroup", { name: "Default model" });
    expect(shown("Model effort")).toBe("Default");
    await userEvent.click(screen.getByRole("combobox", { name: "Model effort" }));
    await userEvent.click(await screen.findByRole("option", { name: "Extra high" }));
    await expect.poll(() => saved.at(-1)).toMatchObject({ effort: "xhigh" });
    await expect.poll(() => shown("Model effort")).toBe("Extra high");
  });

  it("saves the chat's model (Sonnet by default) and effort (Low by default)", async () => {
    const saved = serve();
    renderWithQuery(<SettingsPage />);
    const chatModel = within(await screen.findByRole("radiogroup", { name: "Chat model" }));
    expect(chatModel.getByRole("radio", { name: "Sonnet" })).toHaveAttribute("aria-checked", "true");
    await userEvent.click(chatModel.getByRole("radio", { name: "Opus" }));
    await expect.poll(() => saved.at(-1)).toMatchObject({ chatModel: "opus" });
    expect(shown("Chat effort")).toBe("Low");
    await userEvent.click(screen.getByRole("combobox", { name: "Chat effort" }));
    await userEvent.click(await screen.findByRole("option", { name: "Medium" }));
    await expect.poll(() => saved.at(-1)).toMatchObject({ chatEffort: "medium" });
  });

  it("shows a failed save under the setting's description, not squeezed beside its control", async () => {
    server.use(
      http.get("/api/settings", () => HttpResponse.json(SETTINGS)),
      http.get("/api/ssh-keys", () => HttpResponse.json([])),
      http.get("/api/auth/state", () =>
        HttpResponse.json({
          setupRequired: false,
          passkeySignIn: false,
          user: { username: "simran", passkeys: [] },
        }),
      ),
      http.put("/api/settings", () =>
        HttpResponse.json({ error: "Disk is full", code: "INTERNAL" }, { status: 500 }),
      ),
    );
    renderWithQuery(<SettingsPage />);
    const defaultModel = within(await screen.findByRole("radiogroup", { name: "Default model" }));
    await userEvent.click(defaultModel.getByRole("radio", { name: "Sonnet" }));
    const error = await screen.findByText("Disk is full");
    expect(error.closest(".setting-what")).not.toBeNull();
    expect(error.closest(".setting-control")).toBeNull();
  });

  it("shows Claude Code signed out with what to do, and checks again on request", async () => {
    server.use(
      http.get("/api/settings", () => HttpResponse.json(SETTINGS)),
      http.get("/api/ssh-keys", () => HttpResponse.json([])),
      http.get("/api/auth/state", () =>
        HttpResponse.json({
          setupRequired: false,
          passkeySignIn: false,
          user: { username: "simran", passkeys: [] },
        }),
      ),
      http.get("/api/claude", () =>
        HttpResponse.json({
          ...signedIn,
          state: "signedOut",
          message: "Claude Code is signed out. Run claude in a terminal, then /login.",
          email: null,
          plan: null,
        }),
      ),
      http.post("/api/claude/check", () => HttpResponse.json(signedIn)),
    );
    const { container } = renderWithQuery(<SettingsPage />);
    expect(await screen.findByText("Claude signed out")).toBeInTheDocument();
    expect(screen.getByText("Run claude in a terminal, then /login.")).toBeInTheDocument();
    await expectAccessible(container);

    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Claude signed in")).toBeInTheDocument();
    expect(screen.getByText("you@example.com · team plan")).toBeInTheDocument();
  });
});
