import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ssh2 from "ssh2";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import { sshFingerprint } from "../../src/server/ssh/fingerprint.js";
import type { DataSourceDto } from "../../src/shared/schemas/data-source.js";
import type { SshKeyDto } from "../../src/shared/schemas/ssh-key.js";
import { fastPasswordHasher, setUpAccount } from "../support/auth.js";
import { FakeClaudeLauncher } from "../support/fake-claude.js";
import { sampleShopBehaviour, sampleShopProject } from "../support/sample-shop-run.js";

const { utils } = ssh2;

const PASSPHRASE = "CANARY-passphrase-5d1c";
const plain = utils.generateKeyPairSync("ed25519");
const protectedKey = utils.generateKeyPairSync("ed25519", {
  passphrase: PASSPHRASE,
  cipher: "aes256-cbc",
  rounds: 16,
});
/** The fingerprint `ssh-keygen -lf key.pub` prints, from the public half. */
const fingerprintOf = (publicKey: string): string => {
  const parsed = utils.parseKey(publicKey);
  if (parsed instanceof Error) throw parsed;
  return sshFingerprint(parsed.getPublicSSH());
};
/** A slice of each private key's body: must never come back from the API or appear in the audit log. */
const keyBody = (pem: string): string => pem.split("\n")[2] ?? "";

let server: ServerContainer | null = null;

afterEach(async () => {
  await server?.http.close();
  server = null;
});

const start = async () => {
  const sshDir = mkdtempSync(join(tmpdir(), "dbg-ssh-"));
  writeFileSync(join(sshDir, "id_work"), plain.private);
  writeFileSync(join(sshDir, "id_work.pub"), plain.public);
  writeFileSync(join(sshDir, "known_hosts"), "github.com ssh-ed25519 AAAA\n");
  writeFileSync(join(sshDir, "config"), "Host *\n  User root\n");
  server = createServerContainer({
    env: {
      DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-keys-")),
      DEBUG_AGENT_SSH_DIR: sshDir,
      DEBUG_AGENT_LOG_LEVEL: "error",
    },
    logSink: { write: () => undefined },
    launcher: new FakeClaudeLauncher(sampleShopBehaviour),
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
  });
  const headers = await setUpAccount(server.http);
  await server.http.inject({
    method: "PUT",
    url: "/api/projects/sample-shop",
    headers,
    payload: sampleShopProject,
  });
  return { s: server, headers };
};

describe("SSH keys saved once, used by every server", () => {
  it("checks keys and passphrases when you save them, and never returns the key", async () => {
    const { s, headers } = await start();
    const post = (payload: Record<string, unknown>) =>
      s.http.inject({ method: "POST", url: "/api/ssh-keys", headers, payload });

    const work = await post({ name: "Work key", privateKey: plain.private });
    expect(work.statusCode).toBe(201);
    expect(work.json<SshKeyDto>()).toMatchObject({
      id: "work-key",
      keyType: "ssh-ed25519",
      fingerprint: fingerprintOf(plain.public),
      isDefault: true, // the first key
      usedBy: [],
    });

    const problems = await Promise.all([
      post({ name: "Laptop", privateKey: protectedKey.private }),
      post({ name: "Laptop", privateKey: protectedKey.private, passphrase: "not-it" }),
      post({ name: "Laptop", privateKey: plain.public }),
      post({ name: "Laptop", privateKey: "hello" }),
    ]);
    // Plain messages, each tagged with the field it belongs to (for showing it under that field).
    expect(problems.map((r) => [r.statusCode, r.json<{ fields: Record<string, string> }>().fields])).toEqual([
      [400, { passphrase: "This key is protected: enter its passphrase." }],
      [400, { passphrase: "The passphrase is wrong." }],
      [400, { privateKey: "That's a public key: use the private key." }],
      [400, { privateKey: "This isn't a private key SSH can read (OpenSSH or PEM format)." }],
    ]);
    // Schema validation: no "body/name" prefix, just the message under "name".
    const unnamed = await post({ name: "", privateKey: plain.private });
    expect(unnamed.json<unknown>()).toEqual({
      error: "Give it a name",
      code: "VALIDATION_FAILED",
      fields: { name: "Give it a name" },
    });
    const laptop = await post({ name: "Laptop", privateKey: protectedKey.private, passphrase: PASSPHRASE });
    expect(laptop.json<SshKeyDto>()).toMatchObject({ id: "laptop", isDefault: false });

    const listed = await s.http.inject({ method: "GET", url: "/api/ssh-keys", headers });
    expect(listed.json<SshKeyDto[]>().map((k) => k.id)).toEqual(["work-key", "laptop"]);
    const audit = s.database
      .all("SELECT payload_json FROM audit_log", z.object({ payload_json: z.string() }))
      .map((r) => r.payload_json)
      .join("\n");
    expect(audit).toContain(fingerprintOf(plain.public));
    for (const text of [listed.body, work.body, laptop.body, audit]) {
      expect(text).not.toContain(keyBody(plain.private));
      expect(text).not.toContain(keyBody(protectedKey.private));
      expect(text).not.toContain(PASSPHRASE);
    }
  });

  it("imports a key file from ~/.ssh by name, never from outside it", async () => {
    const { s, headers } = await start();
    const files = await s.http.inject({ method: "GET", url: "/api/ssh-keys/files", headers });
    expect(files.json<string[]>()).toEqual(["id_work"]); // not .pub, known_hosts or config

    const imported = await s.http.inject({
      method: "POST",
      url: "/api/ssh-keys/import",
      headers,
      payload: { name: "Work key", file: "id_work" },
    });
    expect(imported.json<SshKeyDto>().fingerprint).toBe(fingerprintOf(plain.public));
    const escape = await s.http.inject({
      method: "POST",
      url: "/api/ssh-keys/import",
      headers,
      payload: { name: "x", file: "../../etc/passwd" },
    });
    expect(escape.statusCode).toBe(400);
  });

  it("lets server sources use a saved key, and won't remove a key that's in use", async () => {
    const { s, headers } = await start();
    await s.http.inject({
      method: "POST",
      url: "/api/ssh-keys",
      headers,
      payload: { name: "Work key", privateKey: plain.private },
    });
    await s.http.inject({
      method: "POST",
      url: "/api/ssh-keys",
      headers,
      payload: { name: "Old key", privateKey: protectedKey.private, passphrase: PASSPHRASE },
    });
    const base = "/api/projects/sample-shop/environments/local/data-sources";
    const add = (name: string, sshKeyId: string | null) =>
      s.http.inject({
        method: "POST",
        url: base,
        headers,
        payload: {
          name,
          kind: "server",
          settings: { host: "10.0.0.5", port: 22, username: "deploy", sshKeyId },
        },
      });

    // No key pasted for these servers: the saved key makes them ready.
    const web = (await add("Web box", "work-key")).json<DataSourceDto>();
    expect(web.ready).toBe(true);
    expect(web.kind === "server" && web.settings.sshKeyId).toBe("work-key");
    expect((await add("Api box", "work-key")).json<DataSourceDto>().ready).toBe(true);
    expect((await add("Bare box", null)).json<DataSourceDto>().ready).toBe(false);
    expect((await add("Ghost box", "missing")).statusCode).toBe(400);

    const inUse = await s.http.inject({ method: "DELETE", url: "/api/ssh-keys/work-key", headers });
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json<{ error: string }>().error).toBe(
      '"Work key" is used by Sample Shop · local · Api box, Sample Shop · local · Web box. Pick another key for them first.',
    );

    const makeDefault = await s.http.inject({ method: "PUT", url: "/api/ssh-keys/old-key/default", headers });
    expect(makeDefault.json<SshKeyDto>().isDefault).toBe(true);
    for (const id of ["web-box", "api-box"])
      await s.http.inject({ method: "DELETE", url: `${base}/${id}`, headers });
    expect(
      (await s.http.inject({ method: "DELETE", url: "/api/ssh-keys/old-key", headers })).statusCode,
    ).toBe(204);
    // The remaining key becomes the default again.
    const left = (await s.http.inject({ method: "GET", url: "/api/ssh-keys", headers })).json<SshKeyDto[]>();
    expect(left).toEqual([expect.objectContaining({ id: "work-key", isDefault: true, usedBy: [] })]);
  });
});
