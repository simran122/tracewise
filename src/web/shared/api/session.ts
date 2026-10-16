import { z } from "zod";
import { request, requestVoid } from "./http.js";

export type SessionState = "ready" | "unauthenticated";

const TOKEN_FRAGMENT = /(?:^#|&)token=([^&]+)/;

/**
 * The server prints `http://127.0.0.1:4317/#token=…`. The token is exchanged once for an HttpOnly cookie and
 * removed from the address bar, so it never sits in history, JS memory, or Referer headers.
 */
export const establishSession = async (): Promise<SessionState> => {
  const token = TOKEN_FRAGMENT.exec(window.location.hash)?.[1];
  if (token) {
    history.replaceState(history.state, "", window.location.pathname + window.location.search);
    await requestVoid("/api/session", { method: "POST", body: { token: decodeURIComponent(token) } }).catch(
      () => undefined,
    );
  }
  try {
    await request("/api/health", z.object({ ok: z.literal(true) }));
    return "ready";
  } catch {
    return "unauthenticated";
  }
};
