import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import wyw from "@wyw-in-js/vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import { fileURLToPath } from "node:url";
const host = process.env.TAURI_DEV_HOST;
const repo = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

// https://vite.dev/config/
export default defineConfig(() => ({
  // The in-app player restores frames and sound with the same code the
  // browser script uses, straight from the repository.
  resolve: {
    alias: {
      "@vatrix/viewer": repo("viewer/vatrix.js"),
      "@vatrix/audio": repo("userscript/src/audio.js"),
      // High-strength playback: the script's restorer, fed from the local file.
      "@vatrix/strong": repo("userscript/src/strong.js"),
      // The share text is written in the format the script's description import reads.
      "@vatrix/settings": repo("userscript/src/settings.js"),
    },
  },
  plugins: [
    react(),
    // Linaria: styled-components syntax, extracted to plain CSS at build time.
    wyw({
      include: ["**/*.{ts,tsx}"],
      // WebView2 is Chromium; legacy vendor prefixes only add bytes.
      prefixer: false,
    }),
  ],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 5173,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 5174,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
    // The aliased modules live outside app/.
    fs: {
      allow: [repo("")],
    },
  },
}));
