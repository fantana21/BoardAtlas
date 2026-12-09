import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// the viewer's own version (package.json), shown in its footer
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// One self-contained page, written into the Python package (src/boardatlas/template/index.html);
// the boardatlas command fills in the design data.
export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  define: { __VIEWER_VERSION__: JSON.stringify(version) },
  build: { outDir: "../src/boardatlas/template", emptyOutDir: true },
});
