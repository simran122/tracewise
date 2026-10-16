import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { server } from "../../test/msw.js";
import { expectAccessible, renderWithQuery } from "../../test/render.js";
import { SetupScreen } from "./SetupScreen.js";
import { SignInScreen } from "./SignInScreen.js";

describe("SignInScreen", () => {
  it("signs in with the password and explains a wrong one", async () => {
    const bodies: unknown[] = [];
    let attempts = 0;
    server.use(
      http.post("/api/auth/login", async ({ request }) => {
        bodies.push(await request.json());
        attempts += 1;
        return attempts === 1
          ? HttpResponse.json({ error: "no", code: "UNAUTHENTICATED" }, { status: 401 })
          : new HttpResponse(null, { status: 204 });
      }),
      http.get("/api/auth/state", () =>
        HttpResponse.json({ setupRequired: false, passkeySignIn: false, user: null }),
      ),
    );
    const user = userEvent.setup();
    const { container } = renderWithQuery(<SignInScreen passkeySignIn={false} />);
    await expectAccessible(container);
    expect(screen.queryByRole("button", { name: /Touch ID/ })).not.toBeInTheDocument();

    await user.type(screen.getByLabelText("Username"), "simran");
    await user.type(screen.getByLabelText("Password"), "wrong one");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("didn't match");

    await user.clear(screen.getByLabelText("Password"));
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await expect.poll(() => bodies.at(-1)).toEqual({ username: "simran", password: "correct horse battery" });
  });
});

describe("SetupScreen", () => {
  it("checks the confirmation and creates the account", async () => {
    const created: unknown[] = [];
    server.use(
      http.post("/api/auth/setup", async ({ request }) => {
        created.push(await request.json());
        return new HttpResponse(null, { status: 201 });
      }),
      http.get("/api/auth/state", () =>
        HttpResponse.json({ setupRequired: false, passkeySignIn: false, user: null }),
      ),
    );
    const user = userEvent.setup();
    let done = false;
    const { container } = renderWithQuery(
      <SetupScreen
        onCreated={() => {
          done = true;
        }}
      />,
    );
    await expectAccessible(container);
    await user.type(screen.getByLabelText("Username"), "simran");
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.type(screen.getByLabelText("Confirm password"), "different password");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(await screen.findByText("The passwords don't match")).toBeInTheDocument();
    expect(created).toEqual([]);

    await user.clear(screen.getByLabelText("Confirm password"));
    await user.type(screen.getByLabelText("Confirm password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Create account" }));
    await expect.poll(() => created).toEqual([{ username: "simran", password: "correct horse battery" }]);
    await expect.poll(() => done).toBe(true);
  });
});
