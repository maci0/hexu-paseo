// Collects what a native Paseo build needs to compile external plugins: the plugin SDK and plugin
// process sources, the esbuild binary, and the C++ sources Porffor would otherwise download. The
// compiled plugin compiler and Porffor are added beside them by the native build.
//
// Usage: node scripts/build-plugin-runtime.mjs --outdir <dir> --porffor-deps <dir> --revision <text>

import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { build } from "esbuild";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = path.resolve(packageRoot, "../..");
const { values } = parseArgs({
  options: {
    outdir: { type: "string" },
    "porffor-deps": { type: "string" },
    revision: { type: "string" },
  },
});
for (const name of ["outdir", "porffor-deps", "revision"]) {
  if (!values[name]) throw new Error(`--${name} is required`);
}
const outDir = path.resolve(values.outdir);
const sdkDir = path.join(outDir, "sdk");

// Porffor compiles one cached object per source file, so ship the files instead of one bundle.
const entries = [
  "@getpaseo/plugin",
  "@getpaseo/plugin/server",
  "@getpaseo/plugin/server/provider",
  "@getpaseo/plugin/server/acp",
  "@getpaseo/plugin/server/usage",
  "zod",
  "./src/server/plugins/native-plugin.ts",
];
const { metafile } = await build({
  stdin: {
    contents: entries
      .map((entry, index) => `export * as entry${index} from ${JSON.stringify(entry)};`)
      .join("\n"),
    resolveDir: packageRoot,
  },
  absWorkingDir: repoRoot,
  bundle: true,
  write: false,
  metafile: true,
  format: "esm",
  platform: "node",
  treeShaking: false,
  logLevel: "error",
});

await rm(outDir, { recursive: true, force: true });
const files = Object.keys(metafile.inputs)
  .filter((file) => !file.startsWith("<"))
  .sort();
const hash = createHash("sha256").update(values.revision);
const directories = new Set();
for (const file of files) {
  const contents = await readFile(path.join(repoRoot, file));
  hash.update(file).update("\0").update(contents);
  await mkdir(path.dirname(path.join(sdkDir, file)), { recursive: true });
  await writeFile(path.join(sdkDir, file), contents);
  for (let directory = path.dirname(file); directory !== "."; directory = path.dirname(directory)) {
    directories.add(directory);
  }
}
for (const directory of directories) {
  const manifest = path.join(directory, "package.json");
  await copyFile(path.join(repoRoot, manifest), path.join(sdkDir, manifest)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
}
const isWin = process.platform === "win32";
await mkdir(path.join(sdkDir, "node_modules/@getpaseo"), { recursive: true });
for (const name of ["client", "plugin", "protocol", "relay"]) {
  const link = path.join(sdkDir, "node_modules/@getpaseo", name);
  const target = isWin ? path.join(sdkDir, "packages", name) : `../../packages/${name}`;
  await symlink(target, link, isWin ? "junction" : "dir");
}
await writeFile(path.join(outDir, "revision"), hash.digest("hex"));

const esbuildPackage = createRequire(path.join(packageRoot, "package.json")).resolve(
  "esbuild/package.json",
);
const esbuildSubpath = isWin ? "esbuild.exe" : "bin/esbuild";
await copyFile(
  createRequire(esbuildPackage).resolve(
    `@esbuild/${process.platform}-${process.arch}/${esbuildSubpath}`,
  ),
  path.join(outDir, isWin ? "esbuild.exe" : "esbuild"),
);
await cp(path.resolve(values["porffor-deps"]), path.join(outDir, "porffor-deps"), {
  recursive: true,
  filter: (source) => path.basename(source) !== ".git",
});
