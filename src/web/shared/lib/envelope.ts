/** A message of one kind, out of a map of kinds to payloads. */
export type Envelope<P, K extends keyof P = keyof P> = {
  readonly [Q in K]: { readonly kind: Q; readonly data: P[Q] };
}[K];

export type EnvelopeHandlers<P> = { readonly [K in keyof P]: (data: P[K]) => void };

/** Hands a message to the handler for its kind (a lookup map, typed end to end). */
export const dispatch = <P, K extends keyof P>(
  handlers: EnvelopeHandlers<P>,
  message: Envelope<P, K>,
): void => {
  handlers[message.kind](message.data);
};
