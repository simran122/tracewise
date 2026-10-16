import {
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponse, RegistrationResponse } from "../../shared/schemas/auth.js";
import type { PasskeyTransport, StoredPasskey } from "../persistence/account-store.js";

export interface CeremonyOptions {
  /** JSON for the browser's WebAuthn call (passed through untouched). */
  readonly options: Readonly<Record<string, unknown>> & { readonly challenge: string };
}

export interface NewPasskey {
  readonly id: string;
  readonly publicKey: Uint8Array;
  readonly counter: number;
  readonly transports: readonly PasskeyTransport[];
}

/**
 * WebAuthn ceremonies (Adapter over SimpleWebAuthn). The browser's responses are zod-validated before they get here;
 * the library does the cryptographic checks: challenge, origin, RP ID, signature, counter, user verification.
 */
export interface PasskeyCeremonies {
  registrationOptions(input: {
    readonly userName: string;
    readonly userId: string;
    readonly exclude: readonly StoredPasskey[];
  }): Promise<CeremonyOptions>;
  verifyRegistration(response: RegistrationResponse, challenge: string): Promise<NewPasskey | null>;
  authenticationOptions(allow: readonly StoredPasskey[]): Promise<CeremonyOptions>;
  verifyAuthentication(
    response: AuthenticationResponse,
    challenge: string,
    passkey: StoredPasskey,
  ): Promise<{ readonly newCounter: number } | null>;
}

export interface WebAuthnSite {
  /** "localhost": passkeys need a host name, not an IP. */
  readonly rpId: string;
  readonly rpName: string;
  readonly origins: readonly string[];
}

const TIMEOUT_MS = 60_000;

export class SimpleWebAuthnCeremonies implements PasskeyCeremonies {
  constructor(private readonly site: WebAuthnSite) {}

  async registrationOptions(input: {
    readonly userName: string;
    readonly userId: string;
    readonly exclude: readonly StoredPasskey[];
  }): Promise<CeremonyOptions> {
    const options = await generateRegistrationOptions({
      rpName: this.site.rpName,
      rpID: this.site.rpId,
      userName: input.userName,
      userID: Buffer.from(input.userId, "base64url"),
      timeout: TIMEOUT_MS,
      attestationType: "none",
      excludeCredentials: input.exclude.map((p) => ({ id: p.id, transports: [...p.transports] })),
      // Touch ID on this Mac: a platform authenticator that verifies the user (fingerprint or Mac password).
      authenticatorSelection: {
        authenticatorAttachment: "platform",
        residentKey: "preferred",
        userVerification: "required",
      },
      preferredAuthenticatorType: "localDevice",
    });
    return { options: { ...options } };
  }

  async verifyRegistration(response: RegistrationResponse, challenge: string): Promise<NewPasskey | null> {
    const result = await verifyRegistrationResponse({
      // Shape validated by registrationResponseSchema; the library checks everything cryptographic.
      response: response as RegistrationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: [...this.site.origins],
      expectedRPID: this.site.rpId,
      requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) return null;
    const { credential } = result.registrationInfo;
    return {
      id: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports?.filter(isKnownTransport) ?? [],
    };
  }

  async authenticationOptions(allow: readonly StoredPasskey[]): Promise<CeremonyOptions> {
    const options = await generateAuthenticationOptions({
      rpID: this.site.rpId,
      timeout: TIMEOUT_MS,
      userVerification: "required",
      allowCredentials: allow.map((p) => ({ id: p.id, transports: [...p.transports] })),
    });
    return { options: { ...options } };
  }

  async verifyAuthentication(
    response: AuthenticationResponse,
    challenge: string,
    passkey: StoredPasskey,
  ): Promise<{ readonly newCounter: number } | null> {
    const result = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge: challenge,
      expectedOrigin: [...this.site.origins],
      expectedRPID: this.site.rpId,
      credential: { id: passkey.id, publicKey: new Uint8Array(passkey.publicKey), counter: passkey.counter },
      requireUserVerification: true,
    }).catch(() => null);
    return result?.verified ? { newCounter: result.authenticationInfo.newCounter } : null;
  }
}

const KNOWN_TRANSPORTS: ReadonlySet<string> = new Set([
  "ble",
  "cable",
  "hybrid",
  "internal",
  "nfc",
  "smart-card",
  "usb",
]);

const isKnownTransport = (value: string): value is PasskeyTransport => KNOWN_TRANSPORTS.has(value);
