import { z } from "zod";

/** Sign-in contracts shared by the server (validation) and the web app (forms). One local account per install. */

export const usernameSchema = z
  .string()
  .trim()
  .min(2, "At least 2 characters")
  .max(40)
  .regex(/^[a-zA-Z0-9._-]+$/, "Letters, digits, dot, dash or underscore");

export const passwordSchema = z.string().min(10, "At least 10 characters").max(200);

export const setupRequestSchema = z.strictObject({ username: usernameSchema, password: passwordSchema });

export const loginRequestSchema = z.strictObject({
  username: z.string().trim().min(1, "Enter your username").max(40),
  password: z.string().min(1, "Enter your password").max(200),
});

export const changePasswordRequestSchema = z.strictObject({
  currentPassword: z.string().min(1, "Enter your current password").max(200),
  newPassword: passwordSchema,
});

export const passkeySummarySchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
});

export const authStateSchema = z.strictObject({
  /** No account yet: show "Create your account". */
  setupRequired: z.boolean(),
  /** At least one passkey exists: offer "Sign in with Touch ID". */
  passkeySignIn: z.boolean(),
  user: z.strictObject({ username: z.string(), passkeys: z.array(passkeySummarySchema) }).nullable(),
});

const base64url = z.string().regex(/^[A-Za-z0-9_-]*$/, "base64url");
const transportSchema = z.enum(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]);

/** What the browser returns from navigator.credentials.create (as JSON). Verified cryptographically on the server. */
export const registrationResponseSchema = z.looseObject({
  id: base64url,
  rawId: base64url,
  type: z.literal("public-key"),
  response: z.looseObject({
    clientDataJSON: base64url,
    attestationObject: base64url,
    transports: z.array(transportSchema).optional(),
  }),
  clientExtensionResults: z.looseObject({}),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
});

/** What the browser returns from navigator.credentials.get (as JSON). */
export const authenticationResponseSchema = z.looseObject({
  id: base64url,
  rawId: base64url,
  type: z.literal("public-key"),
  response: z.looseObject({
    clientDataJSON: base64url,
    authenticatorData: base64url,
    signature: base64url,
    userHandle: base64url.optional(),
  }),
  clientExtensionResults: z.looseObject({}),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
});

export const registerPasskeyRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(60),
  response: registrationResponseSchema,
});

/** Ceremony options are produced by the server's WebAuthn library and passed to the browser untouched. */
export const ceremonyOptionsSchema = z.looseObject({ challenge: base64url });

export const passkeyLoginOptionsSchema = z.strictObject({
  challengeId: z.string(),
  options: ceremonyOptionsSchema,
});

export const passkeyLoginRequestSchema = z.strictObject({
  challengeId: z.string().min(1).max(100),
  response: authenticationResponseSchema,
});

export type AuthState = z.infer<typeof authStateSchema>;
export type PasskeySummary = z.infer<typeof passkeySummarySchema>;
export type SetupRequest = z.infer<typeof setupRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;
export type RegistrationResponse = z.infer<typeof registrationResponseSchema>;
export type AuthenticationResponse = z.infer<typeof authenticationResponseSchema>;
