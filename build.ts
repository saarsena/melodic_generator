import * as esbuild from "esbuild";
import * as fs from "node:fs";

const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const production = process.argv.includes("--production");

// The engines are shared: extension.ts imports them directly, and the webview
// gets them injected into interface.html as the MelodyEngine global.
const engineBuild = await esbuild.build({
  entryPoints: ["src/engines.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "MelodyEngine",
  platform: "browser",
  minify: production,
  sourcemap: false,
});
const engineCode = engineBuild.outputFiles[0].text;

const inlineEnginePlugin: esbuild.Plugin = {
  name: "inline-engine",
  setup(build) {
    build.onLoad({ filter: /interface\.html$/ }, async (args) => {
      const html = await fs.promises.readFile(args.path, "utf8");
      if (!html.includes("/*__ENGINE__*/")) {
        throw new Error("interface.html is missing the /*__ENGINE__*/ placeholder");
      }
      return {
        contents: html.replace("/*__ENGINE__*/", () => engineCode),
        loader: "text",
      };
    });
  },
};

await esbuild.build({
  entryPoints: ["src/extension.ts"],
  outfile: manifest.entry,
  bundle: true,
  format: "cjs",
  platform: "node",
  sourcesContent: false,
  logLevel: "info",
  minify: production,
  sourcemap: !production,
  loader: { ".html": "text" },
  plugins: [inlineEnginePlugin],
});
