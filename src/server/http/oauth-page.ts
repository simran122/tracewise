import { APP_NAME } from "../../shared/constants.js";

const ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

/** Inline styles only, so the page needs nothing from the app (no scripts at all). */
const STYLE = [
  ":root{color-scheme:light dark;font:15px/1.5 -apple-system,system-ui,sans-serif}",
  "body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText}",
  "main{max-width:28rem;padding:24px;text-align:center}",
  "h1{font-size:18px;margin:0 0 8px}",
  "p{margin:0;opacity:.75}",
].join("");

export interface OAuthResultPage {
  readonly html: string;
  readonly contentSecurityPolicy: string;
}

/**
 * The tiny page the browser shows after Atlassian's consent: "Connected" or the reason it failed. It never contains
 * the code, the state or a token, and the dashboard tab updates on its own (a `jira` app event).
 */
export const oauthResultPage = (failure: string | null): OAuthResultPage => {
  const [title, line] =
    failure === null
      ? ["Connected", "Jira is connected. You can close this tab."]
      : ["Jira didn't connect", failure];
  return {
    html: [
      "<!doctype html>",
      '<html lang="en"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      `<title>${escapeHtml(`${title} · ${APP_NAME}`)}</title>`,
      `<style>${STYLE}</style></head>`,
      `<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(line)}</p></main></body></html>`,
    ].join(""),
    contentSecurityPolicy: "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  };
};
