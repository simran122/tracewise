import { execFile } from "node:child_process";

/** Opens a page in your browser (an OAuth consent page). Mac-only behind this interface; tests capture the URL. */
export interface UrlOpener {
  open(url: URL): Promise<void>;
}

/** macOS `open`: the URL goes to your default browser. Only web URLs; it's a page to show, never a file or an app. */
export class MacUrlOpener implements UrlOpener {
  open(url: URL): Promise<void> {
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return Promise.reject(new Error(`Refusing to open a non-web URL (${url.protocol})`));
    }
    return new Promise((resolve, reject) => {
      execFile("/usr/bin/open", [url.href], (error) => {
        if (error) reject(new Error("Couldn't open the browser"));
        else resolve();
      });
    });
  }
}
