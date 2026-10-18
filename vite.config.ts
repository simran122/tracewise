import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Plugin, defineConfig } from "vite";

const SERVER = "http://127.0.0.1:4317";
const OUT_DIR = fileURLToPath(new URL("dist/web", import.meta.url));
/** How long a previous build's files stay, for pages that were open before the rebuild. */
const KEEP_OLD_ASSETS_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A page opened before a rebuild still asks for the old file names (an icon or screen it hasn't loaded yet): keep the
 * previous builds' assets for a week instead of emptying the folder, and delete older ones.
 */
const pruneOldAssets = (): Plugin => ({
  name: "prune-old-assets",
  apply: "build",
  writeBundle(_options, bundle) {
    const assets = join(OUT_DIR, "assets");
    const current = new Set(Object.keys(bundle).map((file) => join(OUT_DIR, file)));
    const cutoff = Date.now() - KEEP_OLD_ASSETS_MS;
    for (const name of readdirSync(assets)) {
      const file = join(assets, name);
      if (!current.has(file) && statSync(file).mtimeMs < cutoff) unlinkSync(file);
    }
  },
});

export default defineConfig({
  root: fileURLToPath(new URL("src/web", import.meta.url)),
  plugins: [react(), babel({ presets: [reactCompilerPreset()] }), pruneOldAssets()],
  build: {
    outDir: OUT_DIR,
    emptyOutDir: false,
    // Lists this build's files, so the bundle check skips the old ones kept for open pages.
    manifest: true,
    // The server's CSP is `default-src 'self'`: every asset must be a real file, never a data: URI.
    assetsInlineLimit: 0,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": { target: SERVER } },
  },
});
