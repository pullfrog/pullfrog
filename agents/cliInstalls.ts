import { readFileSync } from "node:fs";
import { installFromNpmTarball } from "../utils/install.ts";
import { getDevDependencyVersion } from "../utils/version.ts";

/** whether this is a musl Linux, such as Alpine: every CLI ships that a build of its own. */
export function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  // the report otherwise looks up the hostname of every open socket, blocking the event loop (absent from @types/node 24)
  Object.assign(process.report, { excludeNetwork: true });
  const report = process.report.getReport();
  const header: unknown = "header" in report ? report.header : undefined;
  return !(typeof header === "object" && header !== null && "glibcVersionRuntime" in header);
}

/** the native binary, from the platform package `@anthropic-ai/claude-code`'s postinstall would copy it from. */
export async function installClaudeCli(): Promise<string> {
  const target = `${process.platform}-${process.arch}${isMusl() ? "-musl" : ""}`;
  return await installFromNpmTarball({
    packageName: `@anthropic-ai/claude-code-${target}`,
    version: getDevDependencyVersion("@anthropic-ai/claude-code"),
    executablePath: process.platform === "win32" ? "claude.exe" : "claude",
  });
}

/** opencode's standard x64 build needs AVX2; its baseline build, for where that is not known, does not. */
function hasAvx2(): boolean {
  if (process.platform !== "linux") return false;
  return /\bavx2\b/.test(readFileSync("/proc/cpuinfo", "utf8"));
}

/** the native binary of either OpenCode generation: `opencode-ai` is V1, `@opencode/cli` V2. */
export async function installOpencodePackage(
  packageName: "opencode-ai" | "@opencode/cli"
): Promise<string> {
  const name = packageName === "opencode-ai" ? "opencode" : packageName;
  const os = process.platform === "win32" ? "windows" : process.platform;
  const baseline = process.arch === "x64" && !hasAvx2() ? "-baseline" : "";
  return await installFromNpmTarball({
    packageName: `${name}-${os}-${process.arch}${baseline}${isMusl() ? "-musl" : ""}`,
    version: getDevDependencyVersion(packageName),
    executablePath: process.platform === "win32" ? "bin/opencode.exe" : "bin/opencode",
  });
}
