import { describe, expect, it } from "vitest";
import { ProjectCredentialService } from "../../../src/server/application/project-credentials.js";
import { MemorySecretStore } from "../../../src/server/core/keychain.js";
import { Database } from "../../../src/server/persistence/database.js";
import { FixedClock } from "../../support/fakes.js";

const setup = () => {
  const secrets = new MemorySecretStore();
  const service = new ProjectCredentialService(new Database(":memory:"), secrets, new FixedClock());
  return { service, secrets };
};

describe("ProjectCredentialService", () => {
  it("stores an API token and returns its secret only server-side", async () => {
    const { service } = setup();
    const added = await service.add("shop", {
      kind: "apiToken",
      environment: "staging",
      label: "Payments API",
      token: "sk-secret",
    });

    const listed = service.list("shop");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ environment: "staging", label: "Payments API", kind: "apiToken" });
    expect(JSON.stringify(listed)).not.toContain("sk-secret");

    expect(await service.secretFor("shop", "staging", added.id)).toEqual({ kind: "apiToken", secret: "sk-secret" });
  });

  it("stores a login with its username, keeping the password only in the secret store", async () => {
    const { service } = setup();
    const added = await service.add("shop", {
      kind: "login",
      environment: "staging",
      label: "Admin login",
      username: "admin@shop.test",
      password: "hunter2",
    });

    expect(service.list("shop")[0]).toMatchObject({ kind: "login", username: "admin@shop.test" });
    expect(JSON.stringify(service.list("shop"))).not.toContain("hunter2");
    expect(await service.secretFor("shop", "staging", added.id)).toEqual({
      kind: "login",
      username: "admin@shop.test",
      secret: "hunter2",
    });
  });

  it("scopes credentials to their project and removes them with their secret", async () => {
    const { service, secrets } = setup();
    const added = await service.add("shop", {
      kind: "apiToken",
      environment: "local",
      label: "Dev",
      token: "tok",
    });
    expect(service.list("other")).toHaveLength(0);
    expect(service.forEnvironment("shop", "local").map((c) => c.id)).toEqual([added.id]);
    expect(service.forEnvironment("shop", "staging")).toEqual([]);
    // Another project or environment never gets its secret.
    expect(await service.secretFor("other", "local", added.id)).toBeNull();
    expect(await service.secretFor("shop", "staging", added.id)).toBeNull();
    expect(await service.secretFor("shop", "local", added.id)).toMatchObject({ secret: "tok" });

    await service.remove("shop", added.id);
    expect(service.list("shop")).toHaveLength(0);
    expect(await service.secretFor("shop", "local", added.id)).toBeNull();
    expect(await secrets.get(`project-credentials/${added.id}/secret`)).toBeNull();
  });
});
