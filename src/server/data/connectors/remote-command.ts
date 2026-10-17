declare const built: unique symbol;

/**
 * A shell command Tracewise built itself from a fixed template. Only the command catalogs (server logs, diagnostics)
 * create them, and the SSH runner accepts nothing else, so no agent text can reach a server's shell: values an agent
 * chose only ever enter through {@link quote}.
 */
export type RemoteCommand = string & { readonly [built]: true };

/** For command catalogs only: wraps a template whose every variable part went through {@link quote}. */
export const remoteCommand = (template: string): RemoteCommand => template as RemoteCommand;

/** Any C0 control character or DEL (newlines would start a new shell command). */
const hasControl = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** POSIX single-quoting: nothing inside is interpreted. Control characters are refused outright. */
export const quote = (value: string): string => {
  if (hasControl(value)) throw new Error("Control characters aren't allowed here.");
  return `'${value.replaceAll("'", `'\\''`)}'`;
};
