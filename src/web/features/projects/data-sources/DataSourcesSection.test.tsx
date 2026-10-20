import { act, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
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
    networkHint: null,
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
  it("asks you to trust the host key; then agents can read every log, with nothing to pick", async () => {
    let current = box();
    const pinned: unknown[] = [];
    const results: ConnectionTestResultDto[] = [
      {
        ok: false,
        summary: `Confirm this server's host key before connecting: ${FINGERPRINT}.`,
        warnings: [],
        hostKey: { fingerprint: FINGERPRINT, changed: false },
      },
      {
        ok: true,
        summary: "Linux 6.8 · deploy@web · UTC+05:30 · 2 logs agents can read",
        warnings: [],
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
    );
    const { container } = renderWithQuery(
      <DataSourcesSection projectId="shop" environment="staging" saved />,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(FINGERPRINT)).toBeInTheDocument();
    await expectAccessible(container);
    await userEvent.click(screen.getByRole("button", { name: "Trust this server" }));
    expect(pinned).toEqual([{ fingerprint: FINGERPRINT }]);

    // Trusting re-runs the test: agents can read every log on the server, with nothing to pick.
    expect(await screen.findByText(/Host key trusted/)).toBeInTheDocument();
    expect(await screen.findByText(/2 logs agents can read/)).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeNull();
    await expectAccessible(container);
  });
});

describe("DataSourcesSection: Test connection", () => {
  it("shows a passing result and its warning for a moment, then clears it", async () => {
    server.use(
      http.get("/api/projects/shop/data-sources", () => HttpResponse.json([box({ hostKey: FINGERPRINT })])),
      http.get("/api/ssh-keys", () => HttpResponse.json([])),
      http.post(`${BASE}/test`, () =>
        HttpResponse.json({
          ok: true,
          summary: "Linux 6.8 · root@web · UTC+05:30 · 3 logs agents can read",
          warnings: ["Connected as root: a dedicated read-only user would be safer."],
        } satisfies ConnectionTestResultDto),
      ),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
      renderWithQuery(<DataSourcesSection projectId="shop" environment="staging" saved />);
      await user.click(await screen.findByRole("button", { name: "Test connection" }));
      expect(await screen.findByText(/a dedicated read-only user would be safer/)).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(screen.queryByText(/would be safer/)).toBeNull();
      expect(screen.queryByText(/3 logs agents can read/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

const api = (apiAddress: string | null): DataSourceDto => ({
  id: "sportradar",
  name: "Sportradar",
  environment: "project",
  kind: "api",
  settings: { provider: "Sportradar", maskPii: true, piiFields: [] },
  credentials: { apiKey: { saved: true, updatedAt: "2026-10-18T10:00:00Z" } },
  ready: true,
  hostKey: null,
  networkHint: null,
  apiAddress,
});

describe("DataSourcesSection: APIs", () => {
  it("says an agent finds a new provider's address, and can't test it before you confirm one", async () => {
    server.use(
      http.get("/api/projects/shop/data-sources", () => HttpResponse.json([api(null)])),
      http.get("/api/ssh-keys", () => HttpResponse.json([])),
    );
    renderWithQuery(<DataSourcesSection projectId="shop" environment="project" saved />);
    expect(await screen.findByText(/an agent finds it in the docs on its first run/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled();
  });

  it("shows the address the key goes to once confirmed, and tests it", async () => {
    server.use(
      http.get("/api/projects/shop/data-sources", () =>
        HttpResponse.json([api("https://api.sportradar.com/cricket/trial/v2/en")]),
      ),
      http.get("/api/ssh-keys", () => HttpResponse.json([])),
    );
    renderWithQuery(<DataSourcesSection projectId="shop" environment="project" saved />);
    expect(await screen.findByText("https://api.sportradar.com/cricket/trial/v2/en")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeEnabled();
  });
});
