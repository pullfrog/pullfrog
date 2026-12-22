import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import { modelAliases, stripProviderPrefix } from "../models.ts";
import { getDevDependencyVersion } from "../utils/version.ts";

const CLAUDE_BIN = join(
  dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-code/package.json")),
  "bin/claude.exe"
);

/**
 * The parts of claude-code's first request it takes from its own table of models: the output cap
 * and the betas. Its endpoint is a local server that refuses the request, so nothing leaves the machine.
 */
async function firstRequest(model: string): Promise<string | undefined> {
  const home = mkdtempSync(join(tmpdir(), "claude-pin-"));
  const request = Promise.withResolvers<string>();
  const server = createServer(async (req, res) => {
    const body = await text(req);
    res.writeHead(401).end();
    if (!req.url?.startsWith("/v1/messages")) return;
    const betas = String(req.headers["anthropic-beta"]).split(",").sort();
    request.resolve(`max_tokens=${JSON.parse(body).max_tokens} betas=${betas}`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("local endpoint has no port");
  // run outside the repo: its `.mcp.json` would start MCP servers that outlive the kill
  const child = spawn(CLAUDE_BIN, ["-p", "hi", "--model", model], {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      ANTHROPIC_API_KEY: "sk-ant-test",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
    stdio: "ignore",
  });
  const exited = once(child, "exit");
  try {
    return await Promise.race([request.promise, exited.then(() => undefined)]);
  } finally {
    child.kill("SIGKILL");
    await exited;
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}

// an id the pinned claude-code doesn't know still goes out, with a 32k output cap and an assumed
// context window, so a resolve bumped without the pin degrades every Claude run and fails none.
// skipped on macOS, where the CLI's keychain lookup under the temporary HOME puts a dialog on screen
it.skipIf(process.platform === "darwin")(
  "the pinned claude-code knows every model an Anthropic alias resolves to",
  async () => {
    const models = modelAliases
      .filter((a) => a.provider === "anthropic" && !a.routing && !a.fallback)
      .map((a) => stripProviderPrefix(a.resolve));
    // an unknown id from each model's own family, since a release can key a beta on the family name
    const control = (model: string) => model.replace(/(-\d+)+$/, "-9-9");
    const ids = [...new Set([...models, ...models.map(control)])];
    const requests = await Promise.all(ids.map(firstRequest));
    const sent = new Map(ids.map((id, i) => [id, requests[i]]));
    expect(requests, "claude-code sent no request").not.toContain(undefined);
    expect(
      models.filter((m) => sent.get(m) === sent.get(control(m))),
      `@anthropic-ai/claude-code ${getDevDependencyVersion("@anthropic-ai/claude-code")} treats these as unknown models; bump it`
    ).toEqual([]);
  },
  60_000
);
