import { ApiError, errorText } from "../../shared/api/http.js";

/** A cancelled or timed-out Touch ID prompt is not an error worth alarming about. */
export const passkeyErrorText = (error: unknown): string =>
  error instanceof Error && error.name === "NotAllowedError"
    ? "Touch ID was cancelled or timed out. Try again, or use your password."
    : errorText(error);

export const signInErrorText = (error: unknown): string =>
  error instanceof ApiError && error.status === 401
    ? "That didn't match. Check your username and password."
    : passkeyErrorText(error);
