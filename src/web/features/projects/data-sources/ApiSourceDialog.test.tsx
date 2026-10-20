import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { server } from "../../../test/msw.js";
import { renderWithQuery } from "../../../test/render.js";
import { DataSourceDialog } from "./DataSourceDialog.js";

const BASE = "/api/projects/parallel/environments/project/data-sources";

const saved = (settings: unknown, ready: boolean): Record<string, unknown> => ({
  id: "meta-marketing-api",
  name: "Meta Marketing API",
  environment: "project",
  credentials: { apiKey: { saved: ready, updatedAt: ready ? "2026-10-18T10:00:00Z" : null } },
  ready,
  hostKey: null,
  networkHint: null,
  kind: "api",
  settings,
});

const open = (): void => {
  server.use(http.get("/api/ssh-keys", () => HttpResponse.json([])));
  renderWithQuery(<DataSourceDialog projectId="parallel" environment="project" onClose={() => undefined} />);
};

describe("Add API: a provider and its key, for the whole project", () => {
  it("asks only for the provider and the key when Tracewise knows the provider", async () => {
    let created: { settings: unknown } | null = null;
    let key: unknown = null;
    server.use(
      http.post(BASE, async ({ request }) => {
        created = (await request.json()) as { settings: unknown };
        return HttpResponse.json(saved(created.settings, false), { status: 201 });
      }),
      http.put(`${BASE}/meta-marketing-api/credentials/apiKey`, async ({ request }) => {
        key = await request.json();
        return HttpResponse.json(saved(created?.settings, true));
      }),
    );
    const user = userEvent.setup();
    open();

    expect(screen.getByRole("heading", { name: "Add API" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.queryByText("Mask personal data")).toBeNull();
    expect(screen.queryByText("Fields to mask")).toBeNull();

    expect(screen.queryByRole("combobox", { name: "Provider" })).toBeNull();
    await user.type(screen.getByRole("textbox", { name: "Provider" }), "Meta Marketing API");
    expect(screen.queryByLabelText("API address")).toBeNull();
    await user.type(screen.getByLabelText("API key or token"), "tok-123");
    await user.click(screen.getByRole("button", { name: "Add" }));

    await expect.poll(() => key).toEqual({ value: "tok-123" });
    expect(created).toMatchObject({
      name: "Meta Marketing API",
      kind: "api",
      settings: { provider: "Meta Marketing API", maskPii: true },
    });
  });

  it("takes a provider you type, and still asks only for its key: agents find the rest", async () => {
    const user = userEvent.setup();
    open();
    await user.type(screen.getByRole("textbox", { name: "Provider" }), "Acme DSP");
    expect(screen.queryByLabelText("API address")).toBeNull();
    expect(screen.getByLabelText("API key or token")).toBeInTheDocument();
  });
});
