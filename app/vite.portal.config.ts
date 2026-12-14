import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// The server's pages (projects, versions, comparing), one file in the Python package
// (src/boardatlas/server/static/portal.html), served by boardatlas-server.
export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  define: { __VIEWER_VERSION__: JSON.stringify(version) },
  build: {
    outDir: "../src/boardatlas/server/static",
    emptyOutDir: true,
    rollupOptions: { input: "portal.html" },
  },
});
