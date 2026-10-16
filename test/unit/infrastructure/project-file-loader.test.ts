import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../../src/server/core/errors.js";
import { ProjectFileLoader } from "../../../src/server/infrastructure/project-file-loader.js";

const FIXTURE = resolve(import.meta.dirname, "../../fixtures/sample-shop/project.json");

const writeProject = async (content: unknown): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "dbg-project-"));
  const file = join(dir, "project.json");
  await writeFile(file, JSON.stringify(content));
  return file;
};

describe("ProjectFileLoader", () => {
  it("loads the sample project and resolves repo paths against the file", async () => {
    const project = await new ProjectFileLoader().load(FIXTURE);
    expect(project.id).toBe("sample-shop");
    expect(project.primaryRepo.id).toBe("shop-web");
    expect(project.repo("shop-api").localPath).toBe(
      resolve(import.meta.dirname, "../../fixtures/sample-shop/shop-api"),
    );
    expect(project.siblingRepoPaths("shop-web")).toEqual([project.repo("shop-api").localPath]);
  });

  it("rejects a repo path that does not exist", async () => {
    const file = await writeProject({
      id: "p",
      name: "P",
      repos: [{ id: "a", name: "A", role: "backend", stack: "node", localPath: "missing" }],
      environments: [{ kind: "local", access: "readWrite" }],
    });
    await expect(new ProjectFileLoader().load(file)).rejects.toThrow(/not a directory/);
  });

  it.each([
    ["duplicate repo ids", { repos: [{ id: "a" }, { id: "a" }] }],
    [
      "two URLs with the same label",
      {
        urls: [
          { label: "API", url: "http://localhost:1" },
          { label: "api", url: "http://localhost:2" },
        ],
      },
    ],
  ])("rejects %s", async (_label, variant) => {
    const repo = { id: "a", name: "A", role: "backend", stack: "node", localPath: "." };
    const file = await writeProject({
      id: "p",
      name: "P",
      repos: "repos" in variant ? variant.repos.map((r) => ({ ...repo, ...r })) : [repo],
      environments: [
        {
          kind: "local",
          access: "readWrite",
          urls: "urls" in variant ? variant.urls : [],
        },
      ],
    });
    await expect(new ProjectFileLoader().load(file)).rejects.toBeInstanceOf(ValidationError);
  });
});
