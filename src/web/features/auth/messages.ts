import { ApiError, errorText } from "../../shared/api/http.js";

/** You closed the Touch ID prompt (or let it time out): your choice, not a failure. */
const isPasskeyCancelled = (error: unknown): boolean =>
  error instanceof Error && (error.name === "NotAllowedError" || error.name === "AbortError");

/** What to say when a Touch ID ceremony fails; null when you cancelled it (nothing to say). */
export const passkeyErrorText = (error: unknown): string | null =>
  isPasskeyCancelled(error) ? null : errorText(error);

export const signInErrorText = (error: unknown): string =>
  error instanceof ApiError && error.status === 401
    ? "That didn't match. Check your username and password."
    : errorText(error);
