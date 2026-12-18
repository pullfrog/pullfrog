import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isServiceUnavailableError, OpenCode } from "@opencode/client";
import { afterAll, expect, it } from "vitest";
import { installOpencodeCli, minimaxEffortVariants } from "../agents/opencodeShared.ts";
import { bundledProviders, getModelEnvVars, installProviders, modelAliases } from "../models.ts";
import {
  awaitPluginActivation,
  openCodeHomeEnv,
  seedModelsCatalog,
} from "../utils/openCodeModels.ts";
import { applyPublishedCatalogs, fetchPublishedCatalogs } from "../utils/publishedCatalogs.ts";

/**
 * opencode V2 builds each model's variants from its own per-vendor rules, and a run's rung must be
 * one of them or it is dropped (`sessionModel` in opencode2.ts). this boots the pinned V2 the way a
 * run does (seeded catalog, a dummy key per provider, the variants our config adds) and fails on
 * any ladder rung it would not send. MiniMax M4 lost its whole ladder this way until pullfrog/pullfrog#141.
 */
process.env.PULLFROG_OPENCODE_VERSION = "2";
process.env.PULLFROG_TEMP_DIR ??= mkdtempSync(join(tmpdir(), "pullfrog-variants-"));

const catalogs = await fetchPublishedCatalogs(AbortSignal.timeout(60_000));
installProviders(applyPublishedCatalogs({ catalogs, providers: bundledProviders }));

const home = mkdtempSync(join(tmpdir(), "opencode-variants-"));
await seedModelsCatalog(home);
const password = randomBytes(12).toString("hex");
const keys = new Set(modelAliases.flatMap((alias) => getModelEnvVars(alias.slug)));
const provider: Record<string, { models: Record<string, unknown> }> = {};
for (const alias of modelAliases) {
  for (const [id, entry] of Object.entries(minimaxEffortVariants(alias.resolve))) {
    provider[id] = { models: { ...provider[id]?.models, ...entry.models } };
  }
}

const server = spawn(
  await installOpencodeCli(),
  ["serve", "--port", "0", "--hostname", "127.0.0.1"],
  {
    cwd: home,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      ...Object.fromEntries([...keys].map((key) => [key, "dummy"])),
      ...openCodeHomeEnv(home),
      OPENCODE_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider }),
    },
  }
);
afterAll(() => server.kill());

const baseUrl = await new Promise<string>((resolve) => {
  server.stdout.on("data", (chunk: Buffer) => {
    const match = /http:\/\/127\.0\.0\.1:\d+/.exec(chunk.toString());
    if (match) resolve(match[0]);
  });
});

it("opencode V2 declares every rung of every catalogued effort ladder", async () => {
  const client = OpenCode.make({
    baseUrl,
    headers: { authorization: `Basic ${btoa(`opencode:${password}`)}` },
  });
  // a loaded runner refuses while plugins are still activating, as a run's server does
  const listed = await awaitPluginActivation({
    name: "opencode models",
    run: () => client.model.list({ location: { directory: home } }),
    isRefusal: (error) => isServiceUnavailableError(error) && error.service === "plugin",
  });
  const declared = new Map(
    listed.data.map((model) => [
      `${model.providerID}/${model.modelID}`,
      model.variants.map((v) => v.id),
    ])
  );
  const dropped = modelAliases.flatMap((alias) => {
    const variants = declared.get(alias.resolve);
    if (alias.fallback || !alias.effort?.length || !variants) return [];
    const missing = alias.effort.filter((rung) => !variants.includes(rung));
    return missing.length > 0
      ? [`${alias.slug}: ${missing.join(", ")} (declares ${variants.join(", ") || "none"})`]
      : [];
  });
  expect(dropped).toEqual([]);
}, 150_000);
