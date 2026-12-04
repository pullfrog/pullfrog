import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parse } from "yaml";

const actionRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** every `main:` and `post:` an action.yml here runs, so a new entrypoint cannot slip past the import guard */
function getEntryPoints(): string[] {
  return globSync(["action.yml", "*/action.yml"], { cwd: actionRoot }).flatMap((path) => {
    const runs = parse(readFileSync(resolve(actionRoot, path), "utf8")).runs;
    return [runs.main, runs.post]
      .filter((entry) => typeof entry === "string")
      .map((entry) => resolve(actionRoot, dirname(path), entry));
  });
}

function isPathImport(specifier: string): boolean {
  return (
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("/") ||
    specifier.startsWith("file:")
  );
}

async function getImportViolations(): Promise<string[]> {
  const result = await build({
    entryPoints: getEntryPoints(),
    outdir: resolve(actionRoot, ".tmp/entrypoint-imports"),
    bundle: true,
    write: false,
    metafile: true,
    platform: "node",
    format: "esm",
    packages: "external",
    logLevel: "silent",
  });

  if (!result.metafile) {
    throw new Error("expected esbuild metafile output");
  }

  const violations: string[] = [];
  for (const [inputPath, input] of Object.entries(result.metafile.inputs)) {
    for (const imported of input.imports) {
      if (!imported.external || isPathImport(imported.path) || isBuiltin(imported.path)) continue;
      violations.push(`${inputPath} imports the package ${imported.path}`);
    }
  }
  return violations;
}

/** `pullfrog/pullfrog/pinned` must declare exactly the root action's inputs and outputs */
function getPinnedViolations(): string[] {
  const root = readFileSync(resolve(actionRoot, "action.yml"), "utf8");
  const pinned = readFileSync(resolve(actionRoot, "pinned/action.yml"), "utf8");
  if (root === pinned) return [];
  return ["pinned/action.yml differs from action.yml; run `cp action.yml pinned/action.yml`"];
}

const violations = [...(await getImportViolations()), ...getPinnedViolations()];
if (violations.length > 0) {
  console.error("entrypoint guard failed:");
  for (const violation of violations.sort()) {
    console.error(`- ${violation}`);
  }
  process.exit(1);
}
console.log("entrypoint guard passed");
