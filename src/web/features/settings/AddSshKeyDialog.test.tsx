import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { server } from "../../test/msw.js";
import { renderWithQuery } from "../../test/render.js";
import { AddSshKeyDialog } from "./AddSshKeyDialog.js";

describe("AddSshKeyDialog errors", () => {
  it("shows each problem under its field, never beside the buttons", async () => {
    const posted: unknown[] = [];
    server.use(
      http.get("/api/ssh-keys/files", () => HttpResponse.json([])),
      http.post("/api/ssh-keys", async ({ request }) => {
        posted.push(await request.json());
        return HttpResponse.json(
          {
            error: "The passphrase is wrong.",
            code: "VALIDATION_FAILED",
            fields: { passphrase: "The passphrase is wrong." },
          },
          { status: 400 },
        );
      }),
    );
    renderWithQuery(<AddSshKeyDialog onClose={() => undefined} />);
    await userEvent.click(await screen.findByRole("radio", { name: "Paste" }));
    await userEvent.type(screen.getByLabelText("Private key"), "-----BEGIN OPENSSH PRIVATE KEY-----");
    await userEvent.click(screen.getByRole("button", { name: "Save key" }));

    // Checked before sending: no request, the message sits under Name.
    expect(posted).toEqual([]);
    expect(screen.getByLabelText("Name")).toHaveAccessibleDescription("Give it a name");

    await userEvent.type(screen.getByLabelText("Name"), "Work key");
    await userEvent.type(screen.getByLabelText("Passphrase"), "nope");
    await userEvent.click(screen.getByRole("button", { name: "Save key" }));
    expect(await screen.findByText("The passphrase is wrong.")).toBeInTheDocument();
    expect(screen.getByLabelText("Passphrase")).toHaveAccessibleDescription("The passphrase is wrong.");
    expect(screen.queryByText(/body\//)).toBeNull();
  });
});
