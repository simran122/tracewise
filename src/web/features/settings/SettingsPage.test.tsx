import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import { server } from "../../test/msw.js";
import { expectAccessible, renderWithQuery, selectedLabel } from "../../test/render.js";
import { SettingsPage } from "./SettingsPage.js";

const SETTINGS: AppSettings = {
  defaultModel: "opus",
  defaultMode: "manual",
  effort: null,
  sandboxByDefault: false,
  skillSources: ["anthropics/skills"],
  timeZone: "Asia/Kolkata",
  browser: "chrome",
};

const shown = (name: string): string => selectedLabel(screen.getByRole("combobox", { name }));

describe("SettingsPage", () => {
  it("loads settings and saves a change immediately", async () => {
    const saved: unknown[] = [];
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
      http.put("/api/settings", async ({ request }) => {
        const body = await request.json();
        saved.push(body);
        return HttpResponse.json(body as AppSettings);
      }),
    );
    const { container } = renderWithQuery(<SettingsPage />);
    const sonnet = await screen.findByRole("radio", { name: "Sonnet" });
    expect(screen.getByRole("radio", { name: "Opus" })).toHaveAttribute("aria-checked", "true");
    expect(await screen.findByText("Signed in as simran")).toBeInTheDocument();
    expect(shown("Time zone")).toBe("Asia/Kolkata");
    await expectAccessible(container);

    await userEvent.click(sonnet);
    await expect.poll(() => saved).toEqual([{ ...SETTINGS, defaultModel: "sonnet" }]);
    // Confirmation shows inline on the changed row, not as a pop-up.
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(screen.getAllByText("Saved")).toHaveLength(1);
    await userEvent.click(screen.getByRole("switch", { name: /sandbox/i }));
    await expect.poll(() => saved.length).toBe(2);

    // Model effort: "Default" leaves it to the CLI; a level is saved as-is.
    expect(shown("Model effort")).toBe("Default");
    await userEvent.click(screen.getByRole("combobox", { name: "Model effort" }));
    await userEvent.click(await screen.findByRole("option", { name: "Extra high" }));
    await expect.poll(() => saved.at(-1)).toMatchObject({ effort: "xhigh" });
    await expect.poll(() => shown("Model effort")).toBe("Extra high");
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
    await userEvent.click(await screen.findByRole("radio", { name: "Sonnet" }));
    const error = await screen.findByText("Disk is full");
    expect(error.closest(".setting-what")).not.toBeNull();
    expect(error.closest(".setting-control")).toBeNull();
  });
});
