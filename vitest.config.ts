import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      // Wrangler imports .html files as text; do the same here.
      name: "html-as-text",
      enforce: "pre",
      transform: (code, id) => (id.endsWith(".html") ? `export default ${JSON.stringify(code)}` : undefined),
    },
  ],
});
