import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { ConnectionTestResultDto, DataSourceDto } from "../../../../shared/schemas/data-source.js";
import { server } from "../../../test/msw.js";
import { expectAccessible, renderWithQuery } from "../../../test/render.js";
import { DataSourcesSection } from "./DataSourcesSection.js";

const FINGERPRINT = "SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU";
const BASE = "/api/projects/shop/environments/staging/data-sources/web-box";

const box = (overrides: Partial<DataSourceDto> = {}): DataSourceDto =>
  ({
    id: "web-box",
    name: "Web box",
    environment: "staging",
    kind: "server",
    settings: {
      host: "10.0.0.5",
      port: 22,
      username: "deploy",
      sshKeyId: null,
      maskPii: true,
      piiFields: [],
    },
    credentials: {
      privateKey: { saved: true, updatedAt: "2026-10-16T10:00:00Z" },
      passphrase: { saved: false, updatedAt: null },
      password: { saved: false, updatedAt: null },
    },
    ready: true,
    hostKey: null,
    logTargets: [],
    ...overrides,
  }) as DataSourceDto;

describe("DataSourcesSection: an environment that isn't saved yet", () => {
  it("says to save your changes first (the page's own Save does it), not to save a project you already saved", () => {
    renderWithQuery(<DataSourcesSection projectId="shop" environment="dev" saved={false} />);
    expect(screen.getByText("Save your changes to add data sources here.")).toBeInTheDocument();
    expect(screen.queryByText(/Save the project first/)).toBeNull();
    // One Save for the page: the section doesn't add a second one.
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("DataSourcesSection: servers", () => {
  it("asks you to trust the host key, then lets you choose which logs agents may read", async () => {
    let current = box();
    const pinned: unknown[] = [];
    const targets: unknown[] = [];
    const results: ConnectionTestResultDto[] = [
      {
        ok: false,
        summary: `Confirm this server's host key before connecting: ${FINGERPRINT}.`,
        warnings: [],
        hostKey: { fingerprint: FINGERPRINT, changed: false },
      },
      {
        ok: true,
        summary: "Linux 6.8 · deploy@web · UTC+05:30 · 2 log targets found",
        warnings: [],
        discovered: [
          { type: "docker", ref: "shop-api" },
          { type: "journal", ref: "nginx.service" },
        ],
      },
    ];
    server.use(
      http.get("/api/projects/shop/data-sources", () => HttpResponse.json([current])),
      http.get("/api/ssh-keys", () => HttpResponse.json([])),
      http.post(`${BASE}/test`, () => HttpResponse.json(results.shift())),
      http.put(`${BASE}/host-key`, async ({ request }) => {
        const body = (await request.json()) as { fingerprint: string };
        pinned.push(body);
        current = box({ ...current, hostKey: body.fingerprint });
        return HttpResponse.json(current);
      }),
      http.put(`${BASE}/log-targets`, async ({ request }) => {
        const body = (await request.json()) as { targets: DataSourceDto["logTargets"] };
        targets.push(body.targets);
        current = box({ ...current, logTargets: body.targets });
        return HttpResponse.json(current);
      }),
    );
    const { container } = renderWithQuery(
      <DataSourcesSection projectId="shop" environment="staging" saved />,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(FINGERPRINT)).toBeInTheDocument();
    await expectAccessible(container);
    await userEvent.click(screen.getByRole("button", { name: "Trust this server" }));
    expect(pinned).toEqual([{ fingerprint: FINGERPRINT }]);

    // Trusting re-runs the test, which lists what it found; nothing is readable until you switch it on.
    const api = await screen.findByRole("switch", { name: "Agents may read docker:shop-api" });
    expect(api).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(/Host key trusted/)).toBeInTheDocument();
    await userEvent.click(api);
    await expect.poll(() => targets).toEqual([[{ type: "docker", ref: "shop-api" }]]);
    expect(await screen.findByRole("switch", { name: "Agents may read docker:shop-api" })).toHaveAttribute(
      "aria-checked",
      "true",
    );

    await userEvent.type(screen.getByRole("textbox", { name: "Add a log file" }), "/srv/app/.env{Enter}");
    expect(await screen.findByText("That file holds secrets, not logs")).toBeInTheDocument();
    expect(targets).toHaveLength(1);
    await userEvent.clear(screen.getByRole("textbox", { name: "Add a log file" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Add a log file" }),
      "/var/log/app/error.log{Enter}",
    );
    await expect
      .poll(() => targets.at(-1))
      .toEqual([
        { type: "docker", ref: "shop-api" },
        { type: "file", ref: "/var/log/app/error.log" },
      ]);
    await expectAccessible(container);
  });
});
