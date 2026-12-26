import { spawnSync } from "node:child_process";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import * as yes from "yes";
import { AGENT_BIN_DIR_RELPATH } from "../agents/nativeFsDenies.ts";
import { log } from "./cli.ts";
import { spawn } from "./subprocess.ts";

export interface InstallFromNpmTarballParams {
  packageName: string;
  version: string;
  executablePath: string;
  installDependencies?: boolean;
  /** leave the platform packages to the postinstall, which fetches the one this machine runs when npm took none. */
  binaryFromPostinstall?: boolean;
}

export interface InstallFromCurlParams {
  installUrl: string;
  executableName: string;
}

export interface InstallFromDirectTarballParams {
  url: string;
  executablePath: string;
  stripComponents?: number;
}

export interface InstallFromGithubParams {
  owner: string;
  repo: string;
  tag?: string;
  assetName?: string;
  executablePath?: string;
  githubInstallationToken?: string;
}

export interface InstallFromGithubTarballParams {
  owner: string;
  repo: string;
  tag?: string;
  assetNamePattern: string;
  executablePath: string;
  githubInstallationToken?: string;
}

interface NpmRegistryData {
  "dist-tags": { latest: string };
  versions: Record<string, unknown>;
}

/**
 * npm's defaults wait 5 min a request with two retries, and its audit can walk every published
 * version of a package, so a slow registry stalls an install for minutes before it fails (#1769,
 * #1784). Every npm the CLI starts, opencode's in-process one included, begins from these; the
 * runner's own `npm_config_*` still wins.
 */
export const NPM_BOUNDED_CONFIG = {
  npm_config_audit: "false",
  npm_config_fetch_timeout: "30000",
  npm_config_fetch_retries: "1",
};

/**
 * The directory of a working `npm-cli.js` and `npx-cli.js`: the npm whose `npx` launched this CLI,
 * which the bootstrap checked runs, else the one beside our node. Self-hosted pools can ship the
 * runner's `externals/node24/bin/npm` and `npx` as copies rather than links, whose
 * `require("../lib/cli.js")` then resolves against `bin/` and fails (#1084, #1490, #1806), and the
 * bootstrap puts that directory first on PATH. `normalizeEnv` has uppercased npx's `npm_execpath`.
 */
function npmCliDir(): string | undefined {
  const dirs = [join(dirname(process.execPath), "../lib/node_modules/npm/bin")];
  if (process.env.NPM_EXECPATH) dirs.unshift(dirname(process.env.NPM_EXECPATH));
  return dirs.find((dir) => existsSync(join(dir, "npm-cli.js")));
}

/** `npmCliDir`'s npm run under our own node, which needs no PATH lookup and so works on Windows too. */
export function resolveNpm() {
  const cliDir = npmCliDir();
  if (cliDir) {
    return {
      command: process.execPath,
      args: [join(cliDir, "npm-cli.js")],
      env: NPM_BOUNDED_CONFIG,
    };
  }
  return { command: "npm", args: [], env: NPM_BOUNDED_CONFIG };
}

/**
 * `npm` and `npx` in `dir`, linked to `npmCliDir`'s scripts, which node loads from their real path so
 * their `require`s resolve; to the ones beside our node when there are none.
 */
export function linkNpm(dir: string): void {
  const cliDir = npmCliDir();
  for (const name of ["npm", "npx"]) {
    const target = cliDir ? join(cliDir, `${name}-cli.js`) : join(dirname(process.execPath), name);
    if (existsSync(target)) symlinkSync(target, join(dir, name));
  }
}

/**
 * Install a CLI tool from an npm package tarball
 * Downloads the tarball, extracts it to a temp directory, and returns the path to the CLI executable
 * The temp directory will be cleaned up by the OS automatically
 */
export async function installFromNpmTarball(params: InstallFromNpmTarballParams): Promise<string> {
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) throw new Error("PULLFROG_TEMP_DIR is not set");

  // one extraction root per package. npm tarballs all unpack to `package/`, so a
  // shared root leaves several CLIs interleaved in one tree and runs each
  // `npm install --production` against the previous package's manifest — which
  // prunes the earlier CLI's own dependencies. main.ts installs opencode for
  // model introspection on every run, so this collides with whichever harness
  // then installs. sealed, since these run outside the sandbox, some of them again mid-run.
  const packageRoot = join(
    tempDir,
    AGENT_BIN_DIR_RELPATH,
    `npm-${params.packageName.replace(/[^a-z0-9]+/gi, "-")}`
  );
  const cliPath = join(packageRoot, "package", params.executablePath);

  if (existsSync(cliPath)) {
    log.debug(`» using cached binary at ${cliPath}`);
    return cliPath;
  }

  const installed = await yes.try(installTarball({ ...params, packageRoot, cliPath }));
  if (installed instanceof Error) {
    // a failed attempt can leave the tarball's placeholder at `cliPath` for the check above to return
    rmSync(packageRoot, { recursive: true, force: true });
    throw installed;
  }
  return cliPath;
}

/**
 * One attempt's bound. A stalled fetch or `npm install` held runs 2-25 min until npm gave up;
 * cut off here, the retry's fresh connection usually lands in seconds (#1784).
 */
const INSTALL_ATTEMPT_MS = 3 * 60_000;

/**
 * each attempt starts from an empty tree, so it can retry once when the platform package fails to land
 * (#1679), and concurrent installs of one package share it rather than racing in that tree
 */
const installTarball = yes.query({
  name: "installFromNpmTarball",
  retry: [5000],
  run: installTarballOnce,
});

async function installTarballOnce(
  params: InstallFromNpmTarballParams & { packageRoot: string; cliPath: string }
) {
  rmSync(params.packageRoot, { recursive: true, force: true });
  const extractedDir = join(params.packageRoot, "package");
  // here, not yes's `timeout`: that rejects the attempt while npm still writes the tree the retry clears
  const deadline = new AbortController();
  const reason = new Error(
    `${params.packageName} did not install within ${INSTALL_ATTEMPT_MS / 1000}s`
  );
  setTimeout(() => deadline.abort(reason), INSTALL_ATTEMPT_MS).unref();
  const signal = deadline.signal;

  // Resolve version if it's a range or "latest"
  let resolvedVersion = params.version;
  if (
    params.version.startsWith("^") ||
    params.version.startsWith("~") ||
    params.version === "latest"
  ) {
    const npmRegistry = process.env.NPM_REGISTRY || "https://registry.npmjs.org";
    log.debug(`» resolving version for ${params.version}...`);
    try {
      const registryResponse = await fetch(`${npmRegistry}/${params.packageName}`, { signal });
      if (!registryResponse.ok) {
        throw new Error(`Failed to query registry: ${registryResponse.status}`);
      }
      const registryData = (await registryResponse.json()) as NpmRegistryData;
      resolvedVersion = registryData["dist-tags"].latest;
      log.debug(`» resolved to version ${resolvedVersion}`);
    } catch (error) {
      log.warning(
        `Failed to resolve version from registry: ${error instanceof Error ? error.message : String(error)}`
      );
      throw error;
    }
  }

  log.debug(`» installing ${params.packageName}@${resolvedVersion}...`);

  mkdirSync(params.packageRoot, { recursive: true });
  const tarballPath = join(params.packageRoot, "package.tgz");

  // Download tarball from npm
  const npmRegistry = process.env.NPM_REGISTRY || "https://registry.npmjs.org";
  // Handle scoped packages (e.g., @scope/package -> @scope%2Fpackage/-/package-version.tgz)
  let tarballUrl: string;
  if (params.packageName.startsWith("@")) {
    const [scope, name] = params.packageName.slice(1).split("/");
    const scopedPackageName = `@${scope}%2F${name}`;
    tarballUrl = `${npmRegistry}/${scopedPackageName}/-/${name}-${resolvedVersion}.tgz`;
  } else {
    tarballUrl = `${npmRegistry}/${params.packageName}/-/${params.packageName}-${resolvedVersion}.tgz`;
  }

  log.debug(`» downloading from ${tarballUrl}...`);
  const response = await fetch(tarballUrl, { signal });
  if (!response.ok) {
    throw new Error(`Failed to download tarball: ${response.status} ${response.statusText}`);
  }

  // Write tarball to file
  if (!response.body) throw new Error("Response body is null");
  const fileStream = createWriteStream(tarballPath);
  await pipeline(response.body, fileStream, { signal });
  log.debug(`» downloaded tarball to ${tarballPath}`);

  // Extract tarball
  log.debug(`» extracting tarball...`);
  const extractResult = spawnSync("tar", ["-xzf", tarballPath, "-C", params.packageRoot], {
    stdio: "pipe",
    encoding: "utf-8",
  });
  if (extractResult.status !== 0) {
    throw new Error(
      `Failed to extract tarball: ${extractResult.stderr || extractResult.stdout || "Unknown error"}`
    );
  }

  // Install dependencies if requested
  if (params.installDependencies) {
    log.debug(`» installing dependencies for ${params.packageName}...`);
    // claude-code and both opencode generations ship a shell placeholder at the executable path,
    // codex ships nothing there, and each postinstall puts the platform binary in its place
    const shipped = statSync(params.cliPath, { throwIfNoEntry: false })?.size;
    const npm = resolveNpm();
    // explicit, so a host `.npmrc` that omits optionals or skips scripts cannot skip the binary
    const optional = params.binaryFromPostinstall ? "--omit=optional" : "--include=optional";
    const installArgs = ["install", "--omit=dev", optional, "--ignore-scripts=false"];
    const installResult = await spawn({
      cmd: npm.command,
      args: [...npm.args, ...installArgs],
      cwd: extractedDir,
      // @anthropic-ai/claude-code (2.1.113+) guards its `prepare` script with an
      // `AUTHORIZED` env check that hard-fails any non-release install. we need
      // its `postinstall` (which copies the native binary from the platform
      // optionalDependency over the bin/claude.exe stub) to run, so we set the
      // flag to no-op the guard. harmless for packages without such a guard.
      // TMPDIR: opencode's postinstall downloads there, and a killed one never deletes what it left.
      env: { ...npm.env, ...process.env, AUTHORIZED: "1", TMPDIR: params.packageRoot },
      signal,
      killGroup: true,
      activityTimeout: 0,
    });
    const npmOutput = `${installResult.stderr}${installResult.stdout}`.trim() || "Unknown error";
    if (installResult.exitCode !== 0) {
      throw new Error(`Failed to install dependencies: ${npmOutput}`);
    }
    // npm exits 0 when an optional platform package fails to land, leaving the placeholder (#1679)
    if (statSync(params.cliPath, { throwIfNoEntry: false })?.size === shipped) {
      throw new Error(
        `npm installed ${params.packageName} without its platform binary: ${npmOutput}`
      );
    }
    log.debug(`» dependencies installed`);
  }

  // checked AFTER the dependency install, not before: codex's vendor dir isn't
  // in the base tarball at all, so its path only exists once `npm install` has run.
  if (!existsSync(params.cliPath)) {
    throw new Error(`Executable not found in extracted package at ${params.cliPath}`);
  }

  // Make the file executable
  chmodSync(params.cliPath, 0o755);

  log.debug(`» ${params.packageName} installed at ${params.cliPath}`);
}

/**
 * Fetch with retry logic if Retry-After header is present
 */
async function fetchWithRetry(
  url: string,
  headers: Record<string, string>,
  errorMessage: string
): Promise<Response> {
  const response = await fetch(url, { headers });
  if (!response.ok) {
    const retryAfter = response.headers.get("Retry-After") || response.headers.get("retry-after");
    if (retryAfter) {
      const waitSeconds = parseInt(retryAfter, 10);
      if (!Number.isNaN(waitSeconds) && waitSeconds > 0) {
        log.info(`» rate limited, waiting ${waitSeconds} seconds before retry...`);
        await sleep(waitSeconds * 1000);
        const retryResponse = await fetch(url, { headers });
        if (!retryResponse.ok) {
          throw new Error(
            `${errorMessage}: ${retryResponse.status} ${retryResponse.statusText} (retry failed)`
          );
        }
        return retryResponse;
      }
    }
    throw new Error(`${errorMessage}: ${response.status} ${response.statusText}`);
  }
  return response;
}

/**
 * Install a CLI tool from GitHub releases
 * Downloads the latest release asset from GitHub and returns the path to the executable
 * The temp directory will be cleaned up by the OS automatically
 */
export async function installFromGithub(params: InstallFromGithubParams): Promise<string> {
  // use a deterministic subdir in PULLFROG_TEMP_DIR so repeated calls are cached
  const pullfrogTemp = process.env.PULLFROG_TEMP_DIR;
  const installDir = pullfrogTemp
    ? join(pullfrogTemp, `github-${params.owner}-${params.repo}`)
    : await mkdtemp(join(tmpdir(), `${params.owner}-${params.repo}-github-`));

  const expectedCliPath = join(installDir, params.executablePath ?? params.assetName ?? "asset");

  if (existsSync(expectedCliPath)) {
    log.debug(`» using cached binary at ${expectedCliPath}`);
    return expectedCliPath;
  }

  log.info(`» installing ${params.owner}/${params.repo} from GitHub releases...`);

  // fetch release from GitHub API (pinned tag or latest)
  const releaseUrl = params.tag
    ? `https://api.github.com/repos/${params.owner}/${params.repo}/releases/tags/${params.tag}`
    : `https://api.github.com/repos/${params.owner}/${params.repo}/releases/latest`;
  log.debug(`» fetching release from ${releaseUrl}...`);

  const headers: Record<string, string> = {};
  if (params.githubInstallationToken) {
    headers.Authorization = `Bearer ${params.githubInstallationToken}`;
  }

  const releaseResponse = await fetchWithRetry(releaseUrl, headers, "Failed to fetch release");

  const releaseData = (await releaseResponse.json()) as {
    tag_name: string;
    assets: Array<{
      name: string;
      browser_download_url: string;
    }>;
  };

  log.debug(`» found release ${releaseData.tag_name}`);

  const asset = releaseData.assets.find((a) => a.name === params.assetName);
  if (!asset) {
    throw new Error(`Asset '${params.assetName}' not found in release ${releaseData.tag_name}`);
  }
  const assetUrl = asset.browser_download_url;

  log.debug(`» downloading asset from ${assetUrl}...`);

  mkdirSync(installDir, { recursive: true });

  // determine file extension and download path
  const urlPath = new URL(assetUrl).pathname;
  const fileName = urlPath.split("/").pop() || "asset";
  const downloadPath = join(installDir, fileName);

  // download the asset
  const assetResponse = await fetchWithRetry(assetUrl, headers, "Failed to download asset");

  if (!assetResponse.body) throw new Error("Response body is null");
  const fileStream = createWriteStream(downloadPath);
  await pipeline(assetResponse.body, fileStream);
  log.debug(`» downloaded asset to ${downloadPath}`);

  // determine the executable path
  const cliPath = params.executablePath ? join(installDir, params.executablePath) : downloadPath;

  if (!existsSync(cliPath)) {
    throw new Error(`Executable not found at ${cliPath}`);
  }

  chmodSync(cliPath, 0o755);
  log.info(`» installed from GitHub release at ${cliPath}`);

  return cliPath;
}

/**
 * Install a CLI tool from a GitHub release tarball
 * Downloads the tar.gz from GitHub releases, extracts it, and returns the path to the CLI executable
 * The temp directory will be cleaned up by the OS automatically
 */
export async function installFromGithubTarball(
  params: InstallFromGithubTarballParams
): Promise<string> {
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) throw new Error("PULLFROG_TEMP_DIR is not set");

  const cliPath = join(tempDir, params.executablePath);

  if (existsSync(cliPath)) {
    log.debug(`» using cached binary at ${cliPath}`);
    return cliPath;
  }

  log.info(`» installing ${params.owner}/${params.repo} from GitHub releases...`);

  // determine platform-specific asset name
  const os = process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const assetName = params.assetNamePattern.replace("{os}", os).replace("{arch}", arch);

  // fetch release from GitHub API (pinned tag or latest)
  const releaseUrl = params.tag
    ? `https://api.github.com/repos/${params.owner}/${params.repo}/releases/tags/${params.tag}`
    : `https://api.github.com/repos/${params.owner}/${params.repo}/releases/latest`;
  log.info(`» fetching release from ${releaseUrl}...`);

  const headers: Record<string, string> = {};
  if (params.githubInstallationToken) {
    headers.Authorization = `Bearer ${params.githubInstallationToken}`;
  }

  const releaseResponse = await fetchWithRetry(releaseUrl, headers, "Failed to fetch release");

  const releaseData = (await releaseResponse.json()) as {
    tag_name: string;
    assets: Array<{
      name: string;
      browser_download_url: string;
    }>;
  };

  log.debug(`» found release: ${releaseData.tag_name}`);

  const asset = releaseData.assets.find((a) => a.name === assetName);
  if (!asset) {
    throw new Error(`Asset '${assetName}' not found in release ${releaseData.tag_name}`);
  }
  const assetUrl = asset.browser_download_url;

  log.debug(`» downloading asset from ${assetUrl}...`);

  const tarballPath = join(tempDir, assetName);

  // download the asset
  const assetResponse = await fetchWithRetry(assetUrl, headers, "Failed to download asset");

  if (!assetResponse.body) throw new Error("Response body is null");
  const fileStream = createWriteStream(tarballPath);
  await pipeline(assetResponse.body, fileStream);
  log.debug(`» downloaded tarball to ${tarballPath}`);

  // extract tar.gz
  log.debug(`» extracting tarball...`);
  const extractResult = spawnSync("tar", ["-xzf", tarballPath, "-C", tempDir], {
    stdio: "pipe",
    encoding: "utf-8",
  });
  if (extractResult.status !== 0) {
    throw new Error(
      `Failed to extract tarball: ${extractResult.stderr || extractResult.stdout || "Unknown error"}`
    );
  }

  if (!existsSync(cliPath)) {
    throw new Error(`Executable not found in extracted tarball at ${cliPath}`);
  }

  // make the file executable
  chmodSync(cliPath, 0o755);

  log.info(`» ${params.owner}/${params.repo} installed at ${cliPath}`);

  return cliPath;
}

/**
 * Install a CLI tool from a direct tarball URL.
 * Downloads the tarball, extracts it to a temp directory, and returns the path to the CLI executable.
 */
export async function installFromDirectTarball(
  params: InstallFromDirectTarballParams
): Promise<string> {
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) throw new Error("PULLFROG_TEMP_DIR is not set");

  const extractDir = join(tempDir, "direct-package");
  const cliPath = join(extractDir, params.executablePath);

  if (existsSync(cliPath)) {
    log.debug(`» using cached binary at ${cliPath}`);
    return cliPath;
  }

  log.info(`» downloading tarball from ${params.url}...`);

  const tarballPath = join(tempDir, "direct-package.tgz");

  const response = await fetchWithRetry(params.url, {}, "failed to download tarball");
  if (!response.body) throw new Error("response body is null");

  const fileStream = createWriteStream(tarballPath);
  await pipeline(response.body, fileStream);
  log.debug(`» downloaded tarball to ${tarballPath}`);

  mkdirSync(extractDir, { recursive: true });

  const tarArgs = ["-xzf", tarballPath, "-C", extractDir];
  if (params.stripComponents !== undefined && params.stripComponents > 0) {
    tarArgs.push(`--strip-components=${Math.floor(params.stripComponents)}`);
  }

  log.debug(`» extracting tarball...`);
  const extractResult = spawnSync("tar", tarArgs, {
    stdio: "pipe",
    encoding: "utf-8",
  });
  if (extractResult.status !== 0) {
    throw new Error(
      `failed to extract tarball: ${extractResult.stderr || extractResult.stdout || "unknown error"}`
    );
  }

  if (!existsSync(cliPath)) {
    throw new Error(`executable not found in extracted tarball at ${cliPath}`);
  }

  chmodSync(cliPath, 0o755);
  log.info(`» installed at ${cliPath}`);

  return cliPath;
}

/**
 * Install a CLI tool from a curl-based install script
 * Downloads the install script, runs it with HOME set to temp directory, and returns the path to the CLI executable
 * The temp directory will be cleaned up by the OS automatically
 */
export async function installFromCurl(params: InstallFromCurlParams): Promise<string> {
  const tempDir = process.env.PULLFROG_TEMP_DIR;
  if (!tempDir) throw new Error("PULLFROG_TEMP_DIR is not set");

  const cliPath = join(tempDir, ".local", "bin", params.executableName);

  if (existsSync(cliPath)) {
    log.debug(`» using cached binary at ${cliPath}`);
    return cliPath;
  }

  log.info(`» installing ${params.executableName}...`);

  const installScriptPath = join(tempDir, "install.sh");

  // Download the install script
  log.debug(`» downloading install script from ${params.installUrl}...`);
  const installScriptResponse = await fetch(params.installUrl);
  if (!installScriptResponse.ok) {
    throw new Error(`Failed to download install script: ${installScriptResponse.status}`);
  }

  if (!installScriptResponse.body) throw new Error("Response body is null");
  const fileStream = createWriteStream(installScriptPath);
  await pipeline(installScriptResponse.body, fileStream);
  log.debug(`» downloaded install script to ${installScriptPath}`);

  // Make install script executable
  chmodSync(installScriptPath, 0o755);

  log.debug(`» installing to temp directory at ${tempDir}...`);

  const installResult = spawnSync("bash", [installScriptPath], {
    cwd: tempDir,
    env: {
      // Run the install script with HOME set to temp directory
      // ensuring a fresh install for each run
      HOME: tempDir,
      // XDG_CONFIG_HOME must match HOME so CLI tools find config in the right place
      XDG_CONFIG_HOME: join(tempDir, ".config"),
      SHELL: process.env.SHELL,
      USER: process.env.USER,
    },
    stdio: "pipe",
    encoding: "utf-8",
  });

  if (installResult.status !== 0) {
    const errorOutput = installResult.stderr || installResult.stdout || "No output";
    throw new Error(
      `Failed to install ${params.executableName}. Install script exited with code ${installResult.status}. Output: ${errorOutput}`
    );
  }

  if (!existsSync(cliPath)) {
    throw new Error(`Executable not found at ${cliPath}`);
  }

  // Ensure binary is executable
  chmodSync(cliPath, 0o755);
  log.info(`» ${params.executableName} installed at ${cliPath}`);

  return cliPath;
}
