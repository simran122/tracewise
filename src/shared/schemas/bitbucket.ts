import { z } from "zod";

/** The Bitbucket connection status shown in Settings — never the token. */
export const bitbucketStatusSchema = z.strictObject({ configured: z.boolean() });
export type BitbucketStatus = z.infer<typeof bitbucketStatusSchema>;

/** Saving the Bitbucket connection (Settings → Bitbucket). The access token lives only in the Keychain. */
export const saveBitbucketTokenSchema = z.strictObject({
  token: z.string().min(1, "Paste a Bitbucket access token"),
});
export type SaveBitbucketToken = z.infer<typeof saveBitbucketTokenSchema>;
