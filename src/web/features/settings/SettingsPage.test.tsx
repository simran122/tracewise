import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { AppSettings } from "../../../shared/schemas/settings.js";
import { server } from "../../test/msw.js";
import { expectAccessible, renderWithQuery } from "../../test/render.js";
import { SettingsPage } from "./SettingsPage.js";

const SETTINGS: AppSettings = {
  defaultModel: "opus",
  defaultMode: "approve",
  sandboxByDefault: false,
  timeZone: "Asia/Kolkata",
  browser: "chrome",
};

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
    expect(screen.getByRole("combobox", { name: "Time zone" })).toHaveTextContent("Asia/Kolkata");
    await expectAccessible(container);

    await userEvent.click(sonnet);
    await expect.poll(() => saved).toEqual([{ ...SETTINGS, defaultModel: "sonnet" }]);
    // Confirmation shows inline on the changed row, not as a pop-up.
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(screen.getAllByText("Saved")).toHaveLength(1);
    await userEvent.click(screen.getByRole("switch", { name: /sandbox/i }));
    await expect.poll(() => saved.length).toBe(2);
  });
});
