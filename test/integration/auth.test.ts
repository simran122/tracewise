import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PasskeyCeremonies } from "../../src/server/auth/passkey-ceremonies.js";
import { MemorySecretStore } from "../../src/server/core/keychain.js";
import { type ServerContainer, createServerContainer } from "../../src/server/container.js";
import type { AuthState } from "../../src/shared/schemas/auth.js";
import { FakeClaudeLauncher } from "../support/fake-claude.js";
import { sampleShopBehaviour } from "../support/sample-shop-run.js";
import { TEST_USER, cookieFrom, fastPasswordHasher, setUpAccount } from "../support/auth.js";

/** Passkeys without a real authenticator: ids starting with "good" verify, anything else fails. */
const fakePasskeys: PasskeyCeremonies = {
  registrationOptions: () => Promise.resolve({ options: { challenge: "reg-challenge" } }),
  verifyRegistration: (response, challenge) =>
    Promise.resolve(
      response.id.startsWith("good") && challenge === "reg-challenge"
        ? { id: response.id, publicKey: new Uint8Array([1, 2, 3]), counter: 0, transports: ["internal"] }
        : null,
    ),
  authenticationOptions: () => Promise.resolve({ options: { challenge: "auth-challenge" } }),
  verifyAuthentication: (response, challenge, passkey) =>
    Promise.resolve(
      response.id.startsWith("good") && challenge === "auth-challenge"
        ? { newCounter: passkey.counter + 1 }
        : null,
    ),
};

const registration = (id: string) => ({
  id,
  rawId: id,
  type: "public-key",
  response: { clientDataJSON: "e30", attestationObject: "o2M", transports: ["internal"] },
  clientExtensionResults: {},
  authenticatorAttachment: "platform",
});

const assertion = (id: string) => ({
  id,
  rawId: id,
  type: "public-key",
  response: { clientDataJSON: "e30", authenticatorData: "AAAA", signature: "c2ln" },
  clientExtensionResults: {},
});

let server: ServerContainer | null = null;

const start = (): ServerContainer => {
  server = createServerContainer({
    env: { DEBUG_AGENT_HOME: mkdtempSync(join(tmpdir(), "dbg-auth-")), DEBUG_AGENT_LOG_LEVEL: "error" },
    logSink: { write: () => undefined },
    // Auth tests never start a run.
    launcher: new FakeClaudeLauncher(sampleShopBehaviour),
    databasePath: ":memory:",
    passwordHasher: fastPasswordHasher(),
    secrets: new MemorySecretStore(),
    passkeys: fakePasskeys,
  });
  return server;
};

const state = async (s: ServerContainer, cookie = ""): Promise<AuthState> =>
  (await s.http.inject({ method: "GET", url: "/api/auth/state", headers: { cookie } })).json<AuthState>();

const login = (s: ServerContainer, password: string) =>
  s.http.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: TEST_USER.username, password },
  });

afterEach(async () => {
  await server?.http.close();
  server = null;
});

describe("account setup and password sign-in", () => {
  it("asks for setup once, then signs in with a long-lived HttpOnly cookie", async () => {
    const s = start();
    expect(await state(s)).toEqual({ setupRequired: true, passkeySignIn: false, user: null });

    const created = await s.http.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
    expect(created.statusCode).toBe(201);
    const setCookie = String(created.headers["set-cookie"]);
    expect(setCookie).toMatch(/HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000/);
    const cookie = cookieFrom(created.headers["set-cookie"]);
    expect(await state(s, cookie)).toMatchObject({
      setupRequired: false,
      user: { username: "simran", passkeys: [] },
    });

    const again = await s.http.inject({ method: "POST", url: "/api/auth/setup", payload: TEST_USER });
    expect(again.statusCode).toBe(409);
  });

  it("rejects weak passwords at setup", async () => {
    const s = start();
    const weak = await s.http.inject({
      method: "POST",
      url: "/api/auth/setup",
      payload: { username: "simran", password: "short" },
    });
    expect(weak.statusCode).toBe(400);
  });

  it("signs in and out", async () => {
    const s = start();
    await setUpAccount(s.http);
    expect((await login(s, "wrong password!")).statusCode).toBe(401);
    const ok = await login(s, TEST_USER.password);
    expect(ok.statusCode).toBe(204);
    const cookie = cookieFrom(ok.headers["set-cookie"]);
    expect((await s.http.inject({ method: "GET", url: "/api/runs", headers: { cookie } })).statusCode).toBe(
      200,
    );

    const out = await s.http.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
    expect(String(out.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await s.http.inject({ method: "GET", url: "/api/runs", headers: { cookie } })).statusCode).toBe(
      401,
    );
  });

  it("locks sign-in after five failures, even for the right password", async () => {
    const s = start();
    await setUpAccount(s.http);
    for (let attempt = 0; attempt < 5; attempt++)
      expect((await login(s, "nope nope nope")).statusCode).toBe(401);
    const locked = await login(s, TEST_USER.password);
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("changing the password signs out other browsers and keeps this one signed in", async () => {
    const s = start();
    const first = await setUpAccount(s.http);
    const other = cookieFrom((await login(s, TEST_USER.password)).headers["set-cookie"]);
    const wrong = await s.http.inject({
      method: "POST",
      url: "/api/auth/password",
      headers: first,
      payload: { currentPassword: "not it at all", newPassword: "a brand new passphrase" },
    });
    expect(wrong.statusCode).toBe(400);
    const changed = await s.http.inject({
      method: "POST",
      url: "/api/auth/password",
      headers: first,
      payload: { currentPassword: TEST_USER.password, newPassword: "a brand new passphrase" },
    });
    expect(changed.statusCode).toBe(204);
    const fresh = cookieFrom(changed.headers["set-cookie"]);
    expect(
      (await s.http.inject({ method: "GET", url: "/api/runs", headers: { cookie: other } })).statusCode,
    ).toBe(401);
    expect(
      (await s.http.inject({ method: "GET", url: "/api/runs", headers: { cookie: fresh } })).statusCode,
    ).toBe(200);
    expect((await login(s, "a brand new passphrase")).statusCode).toBe(204);
  });

  it("sends pages opened on 127.0.0.1 to localhost (passkeys need a host name)", async () => {
    const s = start();
    const page = await s.http.inject({
      method: "GET",
      url: "/runs?tab=rca",
      headers: { host: "127.0.0.1:4317" },
    });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toBe("http://localhost:4317/runs?tab=rca");
    const api = await s.http.inject({
      method: "GET",
      url: "/api/auth/state",
      headers: { host: "127.0.0.1:4317" },
    });
    expect(api.statusCode).toBe(200);
  });
});

describe("Touch ID passkeys", () => {
  it("adds a passkey when signed in, then signs in with it", async () => {
    const s = start();
    const headers = await setUpAccount(s.http);

    expect((await s.http.inject({ method: "POST", url: "/api/auth/passkeys/options" })).statusCode).toBe(401);
    const options = await s.http.inject({ method: "POST", url: "/api/auth/passkeys/options", headers });
    expect(options.json()).toEqual({ challenge: "reg-challenge" });
    const added = await s.http.inject({
      method: "POST",
      url: "/api/auth/passkeys",
      headers,
      payload: { name: "This Mac", response: registration("good-key") },
    });
    expect(added.statusCode).toBe(201);
    expect(await state(s)).toMatchObject({ passkeySignIn: true, user: null });

    const signInOptions = await s.http.inject({ method: "POST", url: "/api/auth/passkey/options" });
    const { challengeId } = signInOptions.json<{ challengeId: string }>();
    const signedIn = await s.http.inject({
      method: "POST",
      url: "/api/auth/passkey",
      payload: { challengeId, response: assertion("good-key") },
    });
    expect(signedIn.statusCode).toBe(204);
    const cookie = cookieFrom(signedIn.headers["set-cookie"]);
    const me = await state(s, cookie);
    expect(me.user?.passkeys[0]).toMatchObject({ id: "good-key", name: "This Mac" });
    expect(me.user?.passkeys[0]?.lastUsedAt).not.toBeNull();

    // A challenge works once.
    const replay = await s.http.inject({
      method: "POST",
      url: "/api/auth/passkey",
      payload: { challengeId, response: assertion("good-key") },
    });
    expect(replay.statusCode).toBe(401);
  });

  it("refuses unverifiable passkeys and removes them on request", async () => {
    const s = start();
    const headers = await setUpAccount(s.http);
    await s.http.inject({ method: "POST", url: "/api/auth/passkeys/options", headers });
    const bad = await s.http.inject({
      method: "POST",
      url: "/api/auth/passkeys",
      headers,
      payload: { name: "Fake", response: registration("bad-key") },
    });
    expect(bad.statusCode).toBe(400);

    await s.http.inject({ method: "POST", url: "/api/auth/passkeys/options", headers });
    await s.http.inject({
      method: "POST",
      url: "/api/auth/passkeys",
      headers,
      payload: { name: "This Mac", response: registration("good-two") },
    });
    const removed = await s.http.inject({ method: "DELETE", url: "/api/auth/passkeys/good-two", headers });
    expect(removed.statusCode).toBe(204);
    expect((await state(s)).passkeySignIn).toBe(false);
    expect((await s.http.inject({ method: "POST", url: "/api/auth/passkey/options" })).statusCode).toBe(404);
  });
});
