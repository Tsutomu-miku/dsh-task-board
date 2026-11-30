import { build } from "esbuild"

await build({
  entryPoints: ["src/client.tsx"],
  outfile: "dist/client.js",
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2020",
  jsx: "automatic",
  external: ["react", "react-dom"],
  loader: { ".svg": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"' },
  minify: true,
  banner: { js: 'window.__ModuleLoader__.load({ id: "dsh-task-board", factory(require) { const module = { exports: {} };' },
  footer: { js: "return module.exports; } });" },
})

await build({
  entryPoints: ["src/hub-client.tsx"],
  outfile: "dist/hub-client.js",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2020",
  jsx: "automatic",
  loader: { ".svg": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"' },
  minify: true,
  legalComments: "inline",
})

await build({
  entryPoints: ["server/mcp/run-tools.mjs"],
  outfile: "dist/board-run-mcp.cjs",
  bundle: true,
  format: "cjs",
  platform: "node",
  target: "node22",
  minify: true,
  legalComments: "inline",
})
