import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import type { InstalledSkill, SkillReview } from "../../../shared/schemas/skills.js";
import { server } from "../../test/msw.js";
import { expectAccessible, renderWithQuery } from "../../test/render.js";
import { SkillsPage } from "./SkillsPage.js";

const SHA = "a".repeat(40);
const CANDIDATE = {
  id: "obra/superpowers:skills/debugging",
  source: "obra/superpowers",
  path: "skills/debugging",
  name: "systematic-debugging",
  description: "Find the root cause before fixing.",
  stars: 12,
  updatedAt: null,
  installed: false,
};
const REVIEW: SkillReview = {
  candidate: CANDIDATE,
  commitSha: SHA,
  hasScripts: true,
  files: [
    { path: "find.sh", size: 20, text: "#!/bin/sh\necho hi\n", script: true },
    { path: "SKILL.md", size: 40, text: "# Systematic debugging\nRoot cause first.", script: false },
  ],
};

describe("SkillsPage", () => {
  it("finds a skill, shows every file and the script warning, and installs the reviewed commit for chosen agents", async () => {
    const installed: unknown[] = [];
    server.use(
      http.get("/api/skills", () => HttpResponse.json([])),
      http.get("/api/skill-suggestions", () => HttpResponse.json([])),
      http.get("/api/skills/search", () => HttpResponse.json({ candidates: [CANDIDATE], problems: [] })),
      http.get("/api/skills/review", () => HttpResponse.json(REVIEW)),
      http.post("/api/skills", async ({ request }) => {
        const body = await request.json();
        installed.push(body);
        const skill: InstalledSkill = {
          name: CANDIDATE.name,
          source: CANDIDATE.source,
          path: CANDIDATE.path,
          description: CANDIDATE.description,
          commitSha: SHA,
          enabled: true,
          agents: ["dbg-triage", "dbg-frontend-debugger"],
          hasScripts: true,
          installedAt: "2026-10-17T10:00:00.000Z",
          update: null,
        };
        return HttpResponse.json(skill, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    const { container } = renderWithQuery(<SkillsPage />);
    expect(await screen.findByText("No skills yet")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Find skills" }));
    await user.click(await screen.findByRole("button", { name: "Review" }));

    const dialog = await screen.findByRole("dialog", { name: "Review systematic-debugging" });
    expect(within(dialog).getByText(`obra/superpowers · commit ${SHA.slice(0, 7)}`)).toBeInTheDocument();
    expect(within(dialog).getByText(/Has scripts/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Root cause first/)).toBeInTheDocument();
    // Other files are listed; their text opens on demand.
    expect(within(dialog).queryByText(/echo hi/)).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Show" }));
    expect(within(dialog).getByText(/echo hi/)).toBeInTheDocument();

    // Agents come from one dropdown: picking an agent replaces "All agents".
    const agents = within(dialog).getByRole("combobox", { name: "Agents" });
    expect(agents).toHaveTextContent("All agents");
    await user.click(agents);
    await user.click(screen.getByRole("option", { name: "Frontend Debugger" }));
    expect(screen.getByRole("listbox")).toHaveAttribute("aria-multiselectable", "true");
    await user.click(screen.getByRole("option", { name: "Lead" }));
    await user.keyboard("{Escape}");
    expect(agents).toHaveTextContent("2 agents");
    await user.click(within(dialog).getByRole("button", { name: "Install" }));
    await expect
      .poll(() => installed)
      .toEqual([{ id: CANDIDATE.id, commitSha: SHA, agents: ["dbg-frontend-debugger", "dbg-triage"] }]);
    await expectAccessible(container);
  });
});
