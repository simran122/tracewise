import { type Locator, type Page, expect, test } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { TEST_USER } from "../support/auth.js";
import { sampleShopProject } from "../support/sample-shop-run.js";

/** The value a Select shows (its trigger also holds every option label, hidden, to size itself). */
const shownIn = (combobox: Locator): Locator => combobox.locator(".select-value .ellipsis");
import { sampleRca } from "../support/samples.js";

const AXE = fileURLToPath(import.meta.resolve("axe-core/axe.min.js"));
const AXE_RUN = `axe.run(document).then((r) => r.violations.map((v) => v.id + ": " + v.nodes.map((n) => JSON.stringify(n.target)).join(" ")))`;

/**
 * Runs in the page: after layout and just before paint, every frame (a ResizeObserver on a probe resized each frame),
 * records how far any chat row runs into the next one. A row painted at its estimated height overlaps the row below:
 * that's the flicker. Installed once the chat list exists, so it runs after the list's own ResizeObserver in each
 * frame and sees what is actually painted.
 */
const OVERLAP_SAMPLER = `
  window.overlaps = [];
  {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;left:0;top:0;height:1px;visibility:hidden";
    document.body.append(probe);
    new ResizeObserver(() => {
      const rows = [...document.querySelectorAll('[aria-label="Conversation"] .virtual-row')]
        .map((row) => row.getBoundingClientRect())
        .sort((a, b) => a.top - b.top);
      for (let i = 0; i + 1 < rows.length; i++) {
        const overlap = rows[i].bottom - rows[i + 1].top;
        if (overlap > 1) window.overlaps.push(Math.round(overlap));
      }
    }).observe(probe);
    let width = 1;
    const tick = () => {
      width = width === 1 ? 2 : 1;
      probe.style.width = width + "px";
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
`;

const signIn = async (page: Page): Promise<void> => {
  await page.goto("/");
  await page.getByLabel("Username").fill(TEST_USER.username);
  await page.getByLabel("Password").fill(TEST_USER.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
};

const startRun = async (page: Page, problem: string): Promise<void> => {
  await page.getByRole("button", { name: "New run" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New run" });
  await expect(shownIn(dialog.getByRole("combobox", { name: "Project" }))).toHaveText(/Sample Shop/);
  await dialog.getByLabel("Problem").fill(problem);
  await dialog.getByRole("button", { name: "Start run" }).click();
  await expect(page).toHaveURL(/\/runs\/[^/?]+\?tab=conversation/);
};

const conversation = (page: Page) => page.getByRole("region", { name: "Conversation" });

test("signs in with the password, rejects a wrong one, and signs out", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Username").fill(TEST_USER.username);
  await page.getByLabel("Password").fill("not my password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("didn't match");

  await signIn(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  await page.goto("/settings");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
});

test("adds Touch ID in Settings and signs in with it", async ({ page }) => {
  // Chrome's virtual authenticator stands in for Touch ID: a platform authenticator with user verification.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  await signIn(page);
  await page.goto("/settings");
  await page.getByRole("button", { name: "Add Touch ID" }).click();
  await expect(page.getByText("This Mac", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Sign in with Touch ID" }).click();
  // Signed in again, on the page we were on, and the passkey records its use.
  await expect(page.getByText("Signed in as simran")).toBeVisible();
  await expect(page.getByText(/used now/)).toBeVisible();

  // Leave the account as other tests expect it.
  await page.goto("/settings");
  await page.getByRole("button", { name: "Remove This Mac" }).click();
  await expect(page.getByRole("button", { name: "Add Touch ID" })).toBeVisible();
});

test("asks about the sandbox, waits for approval, and delivers the RCA; then the Lead answers in chat", async ({
  page,
}) => {
  await signIn(page);
  await startRun(page, "Cart page crashes on null.toFixed");

  const sandbox = conversation(page).getByRole("article", { name: "Sandbox question" });
  await expect(sandbox.getByText("Recommended: no.")).toBeVisible();
  await sandbox.getByRole("button", { name: "Yes, use the sandbox" }).click();
  await expect(sandbox.getByText("Sandbox on")).toBeVisible();

  const approval = conversation(page).getByRole("article", { name: "Approval for Bash" });
  await expect(approval.getByText('"command": "node repro.js"')).toBeVisible();
  await approval.getByRole("button", { name: "Approve" }).click();

  await conversation(page).getByRole("link", { name: "Open the RCA" }).click();
  await expect(page.getByRole("heading", { level: 2, name: sampleRca().title })).toBeVisible();
  await expect(page.getByRole("tab", { name: /RCA/ })).toHaveAttribute("aria-selected", "true");
  // The RCA proposes a change in shop-web, so it can be applied from here (the fix itself: fix-flow.test.ts).
  await expect(page.getByRole("button", { name: "Fix it" })).toBeVisible();

  await page.getByRole("tab", { name: /Conversation/ }).click();
  await page.getByLabel("Message the Lead").fill("Why is the total null?");
  await page.keyboard.press("Enter");
  await expect(
    conversation(page).getByText("The cart total is null because the price API returns null."),
  ).toBeVisible();

  const lanes = page.getByRole("radiogroup", { name: "Conversation lane" });
  await lanes.getByRole("radio", { name: /shop-api/ }).click();
  await expect(conversation(page).getByText("Why is the total null?")).toHaveCount(0);

  await page.getByRole("tab", { name: /Evidence/ }).click();
  await expect(page.getByText(/\d+ items/)).toBeVisible();
});

test("the chat never paints rows on top of each other while messages arrive", async ({ page }) => {
  // Bursts like a real run's (P4d): text, tool calls and tall approval cards tens of milliseconds apart, while the
  // chat follows the bottom. That's when rows were painted at their estimated height (the flicker you saw).
  const at = "2026-10-17T11:18:20.000Z";
  const base = { runId: "burst", at, phase: "triage" } as const;
  // A live session: its "working" row trails the chat, under each new message (as in your run).
  const burst: Record<string, unknown>[] = [
    { ...base, type: "sessionStarted", sessionId: "s1", model: "opus", cwd: "/repos/shop-web" },
    { ...base, type: "agentText", text: "Starting." },
  ];
  for (let i = 0; i < 18; i++) {
    burst.push({
      ...base,
      type: "agentText",
      text: `Step ${String(i)}: checking the quote request and the API response.`,
    });
    burst.push({
      ...base,
      type: "toolCall",
      toolUseId: `t${String(i)}`,
      toolName: "Bash",
      input: { command: `node repro-${String(i)}.js` },
    });
    burst.push({
      ...base,
      type: "approvalRequested",
      approvalId: `a${String(i)}`,
      toolName: "Bash",
      input: { command: `node repro-${String(i)}.js`, description: "Reproduce the crash" },
      reason: "Bash is outside the read-only list.",
      toolUseId: null,
    });
    burst.push({
      ...base,
      type: "approvalResolved",
      approvalId: `a${String(i)}`,
      decision: "approved",
      note: null,
    });
  }
  // Set once the run exists: the burst is that run's events, on the tab's one live stream.
  let runId = "";
  const stream = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    response.write(`event: ready\ndata: ${JSON.stringify({ streamId: "burst" })}\n\n`);
    burst.forEach((event, index) => {
      setTimeout(
        () => {
          const data = { seq: index + 1, event: { ...event, runId } };
          response.write(`event: run-event\ndata: ${JSON.stringify(data)}\n\n`);
        },
        // The first two open the chat; the burst starts once the sampler is in.
        index < 2 ? 200 : 1500 + index * 40,
      );
    });
  });
  await new Promise<void>((resolve) => stream.listen(0, "127.0.0.1", resolve));
  const { port } = stream.address() as AddressInfo;

  await page.setViewportSize({ width: 1280, height: 640 });
  await signIn(page);
  await startRun(page, "Overlap check on the cart");
  // The same answer as the run before, so the next test still finds it pre-selected.
  await conversation(page)
    .getByRole("article", { name: "Sandbox question" })
    .getByRole("button", { name: "Yes, use the sandbox" })
    .click();
  await conversation(page)
    .getByRole("article", { name: "Approval for Bash" })
    .getByRole("button", { name: "Approve" })
    .click();
  await expect(conversation(page).getByRole("link", { name: "Open the RCA" })).toBeVisible();
  const runUrl = page.url();

  // The same run page, shown as still running, with its live stream replaced by the burst.
  runId = new URL(runUrl).pathname.split("/")[2] ?? "";
  await page.route(/\/api\/stream$/, (route) => route.continue({ url: `http://127.0.0.1:${String(port)}/` }));
  await page.route(/\/api\/stream\/burst\/runs\//, (route) => route.fulfill({ status: 204 }));
  await page.route(/\/api\/runs\/[^/?]+(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const detail = z.looseObject({}).parse(await response.json());
    await route.fulfill({ response, json: { ...detail, status: "triage" } });
  });
  await page.goto(runUrl);
  await expect(conversation(page).getByText("Starting.")).toBeVisible();
  await page.evaluate(OVERLAP_SAMPLER);
  await expect(conversation(page).getByText("Step 17: checking")).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(500);
  stream.close();
  expect(await page.evaluate("window.overlaps")).toEqual([]);
});

test("a denied action tells the agent why and the run still finishes", async ({ page }) => {
  await signIn(page);
  await startRun(page, "Second look at the cart");
  const sandbox = conversation(page).getByRole("article", { name: "Sandbox question" });
  // Pre-selected from the previous run's answer for this project.
  await expect(sandbox.getByRole("button", { name: "Yes, use the sandbox" })).toHaveClass(/btn-primary/);
  await sandbox.getByRole("button", { name: "No sandbox" }).click();

  const approval = conversation(page).getByRole("article", { name: "Approval for Bash" });
  await approval.getByRole("button", { name: "Deny…" }).click();
  await approval.getByLabel(/Why deny/).fill("not on my machine");
  await approval.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(approval.getByText("Denied")).toBeVisible();
  await expect(conversation(page).getByRole("link", { name: "Open the RCA" })).toBeVisible();
});

test("Memory is a table: sort, filter, search and page through finished RCAs; each opens its RCA", async ({
  page,
}) => {
  await signIn(page);
  await page
    .getByRole("complementary", { name: "Main navigation" })
    .getByRole("link", { name: "Memory" })
    .click();
  const table = page.getByRole("table", { name: "Past RCAs" });
  await expect(table.getByRole("row").nth(1)).toBeVisible();
  const finished = await table.getByRole("row").count();
  await expect(page.getByRole("navigation", { name: "Pages" })).toContainText(
    `1–${finished - 1} of ${finished - 1}`,
  );

  const when = table.getByRole("columnheader", { name: "When" });
  await expect(when).toHaveAttribute("aria-sort", "descending");
  await when.getByRole("button").click();
  await expect(when).toHaveAttribute("aria-sort", "ascending");
  await expect(page).toHaveURL(/sort=date&dir=asc|dir=asc.*sort=date/);
  await table.getByRole("columnheader", { name: "Severity" }).getByRole("button").click();
  await expect(table.getByRole("columnheader", { name: "Severity" })).toHaveAttribute(
    "aria-sort",
    "descending",
  );

  await page.getByRole("combobox", { name: "Severity" }).click();
  await page.getByRole("option", { name: "SEV1" }).click();
  await expect(page.getByRole("heading", { name: "No past RCA matches" })).toBeVisible();
  await page.getByRole("combobox", { name: "Severity" }).click();
  await page.getByRole("option", { name: "All severities" }).click();

  await page.getByLabel("Search past RCAs").fill("quote quantity");
  await expect(page.getByText("Best match first.")).toBeVisible();
  await expect(table.getByText("shop-web:src/api/quote.js:6").first()).toBeVisible();
  await page.getByLabel("Search past RCAs").fill("kubernetes eviction");
  await expect(page.getByRole("heading", { name: "No past RCA matches" })).toBeVisible();
  await page.getByLabel("Search past RCAs").fill("qty");
  await table.getByRole("link", { name: sampleRca().title }).first().click();
  await expect(page).toHaveURL(/\/runs\/[^/?]+\?tab=rca/);
  await expect(page.getByRole("tab", { name: /RCA/ })).toHaveAttribute("aria-selected", "true");
});

test("New run opens straight to its form from any page, never to a loading block", async ({ page }) => {
  await signIn(page);
  // A fresh load of a page that doesn't use Settings itself: the app has to have loaded them already.
  const settingsLoaded = page.waitForResponse((response) => response.url().endsWith("/api/settings"), {
    timeout: 5_000,
  });
  await page.goto("/projects");
  await settingsLoaded;
  // Runs in the page (a string: this file has no DOM types): notes any loading block shown inside a dialog.
  await page.evaluate(`
    window.newRunSkeleton = false;
    new MutationObserver(() => {
      if (document.querySelector("dialog .skeleton")) window.newRunSkeleton = true;
    }).observe(document.body, { subtree: true, childList: true });
  `);
  await page.getByRole("button", { name: "New run" }).first().click();
  await expect(page.getByRole("dialog", { name: "New run" }).getByLabel("Problem")).toBeVisible();
  expect(await page.evaluate("window.newRunSkeleton")).toBe(false);
});

test("New run is as tall as its form: no empty band above its buttons, nothing to scroll", async ({
  page,
}) => {
  // Tall enough that the dialog's own height, not the window, decides.
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signIn(page);
  await page.getByRole("button", { name: "New run" }).first().click();
  await expect(page.getByRole("dialog", { name: "New run" }).getByLabel("Problem")).toBeVisible();
  const fit = await page.evaluate<{ gap: number; scrolls: boolean }>(`(() => {
    const body = document.querySelector("dialog[open] .dialog-content");
    const form = body.querySelector("form");
    return {
      gap: body.getBoundingClientRect().bottom - form.getBoundingClientRect().bottom,
      scrolls: body.scrollHeight > body.clientHeight,
    };
  })()`);
  expect(fit.scrolls).toBe(false);
  expect(fit.gap).toBeLessThan(60);
});

test("an empty tab shows its message in the middle of the tab, not at the top", async ({ page }) => {
  await signIn(page);
  // A run waiting at triage's approval: no RCA, no evidence, no changes yet.
  const created = await page.request.post("/api/runs", {
    data: {
      projectId: "sample-shop",
      environment: "local",
      problem: "Empty tabs",
      sandbox: false,
      mode: "manual",
    },
  });
  const { id } = z.object({ id: z.string() }).parse(await created.json());
  try {
    for (const tab of ["rca", "evidence", "changes"]) {
      await page.goto(`/runs/${id}?tab=${tab}`);
      await expect(page.locator(".tab-scroll .empty-title")).toBeVisible();
      // Runs in the page (a string: this file has no DOM types): the message's centre against the tab's.
      const offset = z.number().parse(
        await page.evaluate(`(() => {
          const area = document.querySelector(".tab-scroll").getBoundingClientRect();
          const parts = [...document.querySelector(".tab-scroll .empty").children].map((el) => el.getBoundingClientRect());
          const middle = (Math.min(...parts.map((r) => r.top)) + Math.max(...parts.map((r) => r.bottom))) / 2;
          return Math.abs(middle - (area.top + area.bottom) / 2);
        })()`),
      );
      expect(offset, tab).toBeLessThan(40);
    }
  } finally {
    // Free the project's repos: only one run may work in them at a time.
    await page.request.post(`/api/runs/${id}/stop`);
    await expect
      .poll(
        async () =>
          z.object({ status: z.string() }).parse(await (await page.request.get(`/api/runs/${id}`)).json())
            .status,
      )
      .toBe("stopped");
  }
});

test("a run started in another project shows in the run list: the project picker follows it", async ({
  page,
}) => {
  await signIn(page);
  // A second project on the same fixture repos.
  const second = { ...sampleShopProject, id: "second-shop", name: "Second Shop" };
  expect((await page.request.put(`/api/projects/${second.id}`, { data: second })).ok()).toBe(true);
  await page.reload();
  // You work in Sample Shop: the run list shows its runs only.
  const picker = page
    .getByRole("complementary", { name: "Main navigation" })
    .getByRole("combobox", { name: "Project" });
  await picker.click();
  await page.getByRole("option", { name: /Sample Shop/ }).click();
  // …and start a run in Second Shop.
  await page.getByRole("button", { name: "New run" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New run" });
  await dialog.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: /Second Shop/ }).click();
  await dialog.getByLabel("Problem").fill("A run in the second project");
  await dialog.getByRole("button", { name: "Start run" }).click();
  await expect(page).toHaveURL(/\/runs\/[^/?]+\?tab=conversation/);
  const id = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  try {
    await expect(page.getByRole("region", { name: "Runs" }).locator(`a[href*="${id}"]`)).toBeVisible();
    await expect(shownIn(picker)).toHaveText("Second Shop");
  } finally {
    // Free the repos: only one run may work in them at a time.
    await page.request.post(`/api/runs/${id}/stop`);
    await expect
      .poll(
        async () =>
          z.object({ status: z.string() }).parse(await (await page.request.get(`/api/runs/${id}`)).json())
            .status,
      )
      .toBe("stopped");
  }
});

test("the run page works in a small window: nothing runs off the side, the message box stays on screen", async ({
  page,
}) => {
  await signIn(page);
  const created = await page.request.post("/api/runs", {
    data: {
      projectId: "sample-shop",
      environment: "local",
      problem: "Small window",
      sandbox: false,
      mode: "manual",
    },
  });
  const { id } = z.object({ id: z.string() }).parse(await created.json());
  const status = async (): Promise<string> =>
    z.object({ status: z.string() }).parse(await (await page.request.get(`/api/runs/${id}`)).json()).status;
  const sizes = [
    { width: 760, height: 520 },
    { width: 1280, height: 480 },
  ];
  const check = async (): Promise<void> => {
    for (const size of sizes) {
      await page.setViewportSize(size);
      for (const tab of ["conversation", "rca", "evidence", "changes"]) {
        await page.goto(`/runs/${id}?tab=${tab}`);
        await expect(page.getByRole("tab", { selected: true })).toBeVisible();
        const overflow = z
          .number()
          .parse(
            await page.evaluate(
              "document.documentElement.scrollWidth - document.documentElement.clientWidth",
            ),
          );
        expect(overflow, `${tab} at ${String(size.width)}×${String(size.height)}`).toBeLessThanOrEqual(0);
      }
      await page.goto(`/runs/${id}?tab=conversation`);
      await expect(page.getByPlaceholder(/Ask the Lead/)).toBeInViewport();
      // The chat gets the room, not a sliver under the run list.
      const chatHeight = z
        .number()
        .parse(await page.evaluate('document.querySelector(".virtual-scroll.messages").clientHeight'));
      expect(chatHeight, `chat at ${String(size.width)}×${String(size.height)}`).toBeGreaterThan(150);
    }
  };
  try {
    // While it runs (waiting for your approval)…
    await check();
    // …and once it's finished, with the RCA, its side panel and the changes.
    await expect
      .poll(async () =>
        z.array(z.unknown()).parse(await (await page.request.get("/api/approvals?status=pending")).json()),
      )
      .not.toEqual([]);
    const pending = z
      .array(z.object({ id: z.string() }))
      .parse(await (await page.request.get("/api/approvals?status=pending")).json());
    for (const approval of pending) {
      await page.request.post(`/api/approvals/${approval.id}/decision`, { data: { approve: true } });
    }
    await page.request.post(`/api/runs/${id}/sandbox`, { data: { enabled: false } });
    await expect.poll(status, { timeout: 20_000 }).toBe("succeeded");
    await check();
  } finally {
    if ((await status()) !== "succeeded") {
      // Free the project's repos: only one run may work in them at a time.
      await page.request.post(`/api/runs/${id}/stop`);
      await expect.poll(status).toBe("stopped");
    }
  }
});

test("the sidebar collapses to icons and the chat can be widened (and reset)", async ({ page }) => {
  await signIn(page);
  await page.getByRole("link", { name: "Runs" }).first().click();
  await page.getByRole("link", { name: sampleRca().title }).first().click();
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(page.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  // Icon-only links keep their names.
  await expect(
    page.getByRole("complementary", { name: "Main navigation" }).getByRole("link", { name: "Memory" }),
  ).toBeVisible();
  // Collapsing touches only the sidebar: technology logos elsewhere stay visible.
  await page.goto("/projects");
  await expect(page.getByRole("img", { name: "React" }).first()).toBeVisible();
  await expect(page.getByRole("img", { name: "Node.js" }).first()).toBeVisible();
  await page.goBack();
  await page.waitForTimeout(400); // the rail's width animation

  const handle = page.getByRole("separator", { name: "Chat width" });
  await expect(handle).toHaveAttribute("aria-valuenow", "760");
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "800");
  await page.reload();
  await expect(page.getByRole("separator", { name: "Chat width" })).toHaveAttribute("aria-valuenow", "800");
  await page.getByRole("separator", { name: "Chat width" }).dblclick();
  await expect(page.getByRole("separator", { name: "Chat width" })).toHaveAttribute("aria-valuenow", "760");
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible();
});

test("one SSH key for every server: import it once, new servers pick it, it can't be removed while used", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/settings");
  const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "SSH keys" }) });
  await panel.getByRole("button", { name: "Add SSH key" }).click();
  const dialog = page.getByRole("dialog", { name: "Add SSH key" });
  // From ~/.ssh is the default; the app found the key file itself.
  await expect(shownIn(dialog.getByRole("combobox", { name: "Key file" }))).toHaveText(/~\/\.ssh\/id_e2e/);
  await dialog.getByLabel("Name").fill("Work key");
  await dialog.getByRole("button", { name: "Save key" }).click();
  await expect(dialog).toBeHidden();
  await expect(panel.getByText("Work key")).toBeVisible();
  await expect(panel.getByText(/^SHA256:/)).toBeVisible();
  await expect(panel.getByText("Default")).toBeVisible();

  await page.goto("/projects/sample-shop?tab=environments");
  await page.getByRole("button", { name: "Add data source" }).first().click();
  const add = page.getByRole("dialog", { name: "Add data source" });
  await add.getByRole("combobox").first().click();
  await page.getByRole("option", { name: /Server/ }).click();
  await expect(shownIn(add.getByRole("combobox", { name: "SSH key" }))).toHaveText(/Work key \(default\)/);
  await expect(add.getByLabel("Private key")).toHaveCount(0); // nothing to paste
  await add.getByLabel("Name").fill("Web box");
  await add.getByLabel("Host or IP").fill("10.0.0.5");
  await add.getByRole("button", { name: "Add", exact: true }).click();
  const card = page.getByRole("article", { name: "Web box" });
  await expect(card.getByText("Ready")).toBeVisible();
  await expect(card.getByText("SSH key:")).toBeVisible();

  await page.goto("/settings");
  await expect(panel.getByText("Used by 1 server")).toBeVisible();
  await panel.getByRole("button", { name: "Remove Work key" }).click();
  await panel.getByRole("button", { name: "Confirm removing Work key" }).click();
  await expect(panel.getByText(/is used by Sample Shop · local · Web box/)).toBeVisible();
});

test("a key can be saved right from the server dialog and is picked at once", async ({ page }) => {
  await signIn(page);
  await page.goto("/projects/sample-shop?tab=environments");
  await page.getByRole("button", { name: "Add data source" }).first().click();
  const add = page.getByRole("dialog", { name: "Add data source" });
  await add.getByRole("combobox").first().click();
  await page.getByRole("option", { name: /Server/ }).click();
  await add.getByRole("button", { name: "Add key" }).click();
  const keyDialog = page.getByRole("dialog", { name: "Add SSH key" });
  await keyDialog.getByLabel("Name").fill("Deploy key");
  await keyDialog.getByRole("button", { name: "Save key" }).click();
  await expect(keyDialog).toBeHidden();
  await expect(shownIn(add.getByRole("combobox", { name: "SSH key" }))).toHaveText(/Deploy key/);
  await expect(add.getByLabel("Private key")).toHaveCount(0);
  await add.getByRole("button", { name: "Cancel" }).click();
});

test("keyboard: command palette and shortcuts", async ({ page }) => {
  await signIn(page);
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  // Focus must land in the search field, so typing works straight away.
  await expect(palette.getByRole("combobox")).toBeFocused();
  await page.keyboard.type("settings");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/settings$/);

  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await expect(page).toHaveURL(/\/approvals$/);

  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("n");
  await expect(page.getByRole("dialog", { name: "New run" })).toBeVisible();
});

test.describe("accessibility", () => {
  // axe is injected as an inline script, which the app's CSP (correctly) blocks; bypass it for these checks only.
  test.use({ bypassCSP: true });

  for (const theme of ["light", "dark"] as const) {
    test(`every page passes axe (including colour contrast) in the ${theme} theme`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: theme });
      await signIn(page);
      // Its own run (waiting at an approval), so the run page and the Approvals inbox have real content.
      const created = await page.request.post("/api/runs", {
        data: {
          projectId: "sample-shop",
          environment: "local",
          problem: `Axe check (${theme})`,
          sandbox: false,
          mode: "manual",
        },
      });
      const { id } = z.object({ id: z.string() }).parse(await created.json());
      const runPath = `/runs/${id}`;
      for (const path of [
        "/",
        "/runs",
        runPath,
        `${runPath}?tab=rca`,
        "/approvals",
        "/projects",
        "/projects/sample-shop",
        "/memory",
        "/skills",
        "/settings",
      ]) {
        await page.goto(path);
        await page.waitForLoadState("networkidle");
        await page.addScriptTag({ path: AXE });
        // Runs in the page (DOM types aren't in this tsconfig); the result is checked as plain data.
        const violations = z.array(z.string()).parse(await page.evaluate(AXE_RUN));
        expect(violations, `${theme} ${path}`).toEqual([]);
      }
      // Free the project's repos: only one run may work in them at a time.
      await page.request.post(`/api/runs/${id}/stop`);
      await expect
        .poll(
          async () =>
            z.object({ status: z.string() }).parse(await (await page.request.get(`/api/runs/${id}`)).json())
              .status,
        )
        .toBe("stopped");
    });
  }
});

test("new project: ids are generated from names, kept unique, and never typed", async ({ page }) => {
  await signIn(page);
  await page.goto("/projects/new?tab=general");
  // No field to type an id into (exact: "Collapse sidebar" also contains "id").
  await expect(page.getByLabel("Id", { exact: true })).toHaveCount(0);

  const name = page.getByLabel("Project name");
  await name.fill("Sample Shop");
  // "sample-shop" is taken by the existing project.
  await expect(page.getByText("Id: sample-shop-2")).toBeVisible();
  await name.fill("Billing Service");
  await expect(page.getByText("Id: billing-service")).toBeVisible();

  await expect(page.getByRole("tab")).toHaveText(["General", "Environments"]);
  await page.getByLabel("Repo name").first().fill("Billing Web");
  await expect(page.getByText("Id: billing-web")).toBeVisible();
  await page
    .getByLabel("Local path")
    .first()
    .fill(sampleShopProject.repos[0]?.localPath ?? "");

  await page.getByRole("tab", { name: "Environments" }).click();
  for (const [index, [label, url]] of [
    ["Web app", "http://localhost:5173"],
    ["Admin panel", "http://localhost:5173/admin"],
  ].entries()) {
    await page.getByRole("button", { name: "Add URL" }).first().click();
    await page
      .getByLabel("Label")
      .nth(index)
      .fill(label ?? "");
    await page
      .getByLabel("URL", { exact: true })
      .nth(index)
      .fill(url ?? "");
  }
  await page.getByRole("tab", { name: "General" }).click();

  await page.getByRole("button", { name: "Save" }).click();
  await expect(page).toHaveURL(/\/projects\/billing-service\?tab=general/);
  await expect(page.getByText("Id: billing-web (fixed)")).toBeVisible();
  await page.reload();
  await page.getByRole("tab", { name: "Environments" }).click();
  await expect(page.getByLabel("Label").nth(1)).toHaveValue("Admin panel");
  await expect(page.getByLabel("URL", { exact: true }).nth(1)).toHaveValue("http://localhost:5173/admin");
});

test("adds a data source; its secret is saved write-only and never comes back to the page", async ({
  page,
}) => {
  const secret = "postgres://app:E2E-CANARY-91@db.internal:5432/shop";
  await signIn(page);
  await page.goto("/projects/sample-shop?tab=environments");
  await page.getByRole("button", { name: "Add data source" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add data source" });
  await dialog.getByLabel("Name").fill("Orders DB");
  await dialog.getByLabel("Connection string").fill(secret);
  await dialog.getByRole("button", { name: "Add" }).click();

  const card = page.getByRole("article", { name: "Orders DB" });
  await expect(card.getByText("Ready")).toBeVisible();
  await expect(card.getByText(/Saved · updated/)).toBeVisible();
  await page.reload();
  await expect(page.getByRole("article", { name: "Orders DB" })).toBeVisible();
  expect(await page.content()).not.toContain("E2E-CANARY-91");

  await page.getByRole("button", { name: "Remove Orders DB" }).click();
  await page.getByRole("button", { name: "Confirm removing Orders DB" }).click();
  await expect(page.getByRole("article", { name: "Orders DB" })).toHaveCount(0);
});

test("pages load without console errors (including Content-Security-Policy refusals)", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error" || /Content Security Policy|unsafe-eval/i.test(message.text()))
      errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await signIn(page);
  for (const path of [
    "/",
    "/runs",
    "/approvals",
    "/projects",
    "/projects/sample-shop?tab=environments",
    "/memory",
    "/settings",
  ]) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
  }
  expect(errors).toEqual([]);
});

test("settings dropdowns are as wide as their longest option, not the whole column", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  await page.goto("/settings");
  const effort = page.getByRole("combobox", { name: "Model effort" });
  const zone = page.getByRole("combobox", { name: "Time zone" });
  const effortWidth = (await effort.boundingBox())?.width ?? 0;
  expect(effortWidth).toBeGreaterThan(80);
  expect(effortWidth).toBeLessThan(200);
  // Picking a shorter value doesn't change the width.
  await effort.click();
  await page.getByRole("option", { name: "Max" }).click();
  expect((await effort.boundingBox())?.width).toBe(effortWidth);
  // A list with longer labels gets a wider select.
  expect((await zone.boundingBox())?.width ?? 0).toBeGreaterThan(effortWidth);
});

test("skills: find in a full-height table, review in a fixed-height modal, install, then see it installed", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/skills");
  await expect(page.getByRole("heading", { name: "No skills yet" })).toBeVisible();
  // Slowed down so the loading state shows: the table's own header with shimmering rows, full height.
  await page.route("**/api/skills/search**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await route.continue();
  });
  await page.getByRole("button", { name: "Find skills" }).click();
  const listLoading = page.getByRole("status", { name: "Loading Skills in your sources" });
  await expect(listLoading).toBeVisible();
  await expect(listLoading.getByText("Source")).toBeVisible();
  expect((await listLoading.boundingBox())?.height ?? 0).toBeGreaterThan(500);

  const table = page.getByRole("table", { name: "Skills in your sources" });
  await expect(table.getByRole("row")).toHaveCount(11); // header + 10 per page
  await expect(page.getByText("1–10 of 12")).toBeVisible();
  await page.getByLabel("Search your skill sources").fill("root cause");
  await expect(table.getByRole("row")).toHaveCount(2);

  await table.getByRole("button", { name: "Review" }).click();
  const dialog = page.getByRole("dialog", { name: "Review root-cause-tracing" });
  await expect(dialog.getByText(/Has scripts/)).toBeVisible();
  const height = (await dialog.boundingBox())?.height ?? 0;
  await dialog.getByRole("button", { name: "Show" }).first().click();
  // A fixed height: opening a file scrolls inside the modal instead of growing it.
  expect((await dialog.boundingBox())?.height).toBe(height);
  await dialog.getByRole("button", { name: "Install", exact: true }).click();
  await expect(dialog).toBeHidden();

  // A review GitHub can't serve: the reason, centred under an error icon, and nothing to install.
  await page.getByLabel("Search your skill sources").fill("timezone");
  // Slowed down so the loading state shows: one shimmer filling the modal's body.
  await page.route("**/api/skills/review**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 800));
    await route.continue();
  });
  await table.getByRole("button", { name: "Review" }).click();
  const failed = page.getByRole("dialog", { name: "Review skill" });
  const loading = failed.getByRole("status", { name: "Loading" });
  await expect(loading).toBeVisible();
  expect((await loading.boundingBox())?.height ?? 0).toBeGreaterThan(400);
  await expect(failed.getByRole("alert")).toHaveText(/hourly limit/);
  await expect(failed.getByRole("button", { name: "Install" })).toBeDisabled();
  await failed.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("tab", { name: "Installed" }).click();
  const installed = page.getByRole("table", { name: "Installed skills" });
  await expect(installed.getByText("root-cause-tracing")).toBeVisible();
  // A check always gives an answer, even when nothing changed.
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Up to date" })).toBeVisible();

  // Your own SKILL.md from a file: preview, agents, install; listed as an uploaded file.
  await page.getByRole("button", { name: "Add SKILL.md" }).click();
  const add = page.getByRole("dialog", { name: "Add a skill from SKILL.md" });
  await expect(add.getByText("Drop your SKILL.md here")).toBeVisible();
  await add.getByRole("combobox", { name: "Agents" }).click();
  await page.getByRole("option", { name: "Infra Debugger" }).click();
  await page.keyboard.press("Escape");
  await expect(add.getByRole("combobox", { name: "Agents" })).toHaveText("Infra Debugger");
  await add.getByLabel("SKILL.md file").setInputFiles({
    name: "SKILL.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(
      "---\nname: deploy-runbook\ndescription: Our deploy checks.\n---\n# Deploy runbook\n",
    ),
  });
  await expect(add.getByText("# Deploy runbook")).toBeVisible();
  // Remove takes the file away and brings the drop area back; then the file is chosen again.
  await add.getByRole("button", { name: "Remove file" }).click();
  await expect(add.getByText("Drop your SKILL.md here")).toBeVisible();
  await expect(add.getByRole("button", { name: "Install" })).toBeDisabled();
  await add.getByLabel("SKILL.md file").setInputFiles({
    name: "SKILL.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(
      "---\nname: deploy-runbook\ndescription: Our deploy checks.\n---\n# Deploy runbook\n",
    ),
  });
  await expect(add.getByText("# Deploy runbook")).toBeVisible();
  await add.getByRole("button", { name: "Install" }).click();
  await expect(add).toBeHidden();
  await expect(installed.getByText("deploy-runbook")).toBeVisible();
  await expect(
    installed.getByRole("row", { name: /deploy-runbook/ }).getByRole("button", { name: "Infra Debugger" }),
  ).toBeVisible();
  await expect(installed.getByText(/^Uploaded file@/)).toBeVisible();

  // Changing its agents: a small dialog, as tall as its one field, whose list still opens in full.
  await installed
    .getByRole("row", { name: /deploy-runbook/ })
    .getByRole("button", { name: "Infra Debugger" })
    .click();
  const agents = page.getByRole("dialog", { name: "Agents for deploy-runbook" });
  await expect(agents.getByLabel("Agents")).toBeVisible();
  const gap = z.number().parse(
    await page.evaluate(`(() => {
      const body = document.querySelector("dialog[open] .dialog-content");
      const last = body.lastElementChild;
      return body.getBoundingClientRect().bottom - last.getBoundingClientRect().bottom;
    })()`),
  );
  expect(gap).toBeLessThan(60);
  await agents.getByLabel("Agents").click();
  await expect(page.getByRole("option", { name: /Lead/ })).toBeInViewport();
  await page.keyboard.press("Escape");
});
