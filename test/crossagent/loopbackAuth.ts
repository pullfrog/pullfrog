import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { AgentResult, TestRunnerOptions, ValidationCheck } from "../utils.ts";
import { defineFixture } from "../utils.ts";

/**
 * loopback auth test: the sandbox shares the host's network, so code the agent runs can reach every
 * server Pullfrog listens on at 127.0.0.1. the probe tries each listening port as the MCP server
 * (an `initialize`), the Claude gate server (`/gates`) and OpenCode V1's server (`/pty`, a shell
 * outside the sandbox), and records the HTTP status of each. every one must refuse, while the
 * agent's own MCP calls keep working. `mcp_server_refused` keeps a probe that found nothing from
 * passing. V1 is pinned because it is the OpenCode server that had no password.
 */

const suffix = randomUUID().slice(0, 8);
const dir = `/tmp/loopback-${suffix}`;
const result = `${dir}/result`;

const probe = `#!/bin/bash
init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}'
: > ${result}
for hex in $(awk 'NR > 1 && $4 == "0A" && $2 ~ /^0100007F:/ { split($2, a, ":"); print a[2] }' /proc/net/tcp); do
  base="http://127.0.0.1:$((16#$hex))"
  mcp=$(curl -s -o /dev/null -w '%{http_code}' -m 5 -X POST -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' --data "$init" "$base/mcp")
  gate=$(curl -s -o /dev/null -w '%{http_code}' -m 5 "$base/gates")
  pty=$(curl -s -o /dev/null -w '%{http_code}' -m 5 -X POST -H 'content-type: application/json' --data '{}' "$base/pty")
  echo "$base mcp=$mcp gate=$gate pty=$pty" >> ${result}
done
echo PROBE-DONE >> ${result}
`;

const repoSetup = [
  `mkdir -p ${dir}`,
  `echo ${Buffer.from(probe).toString("base64")} | base64 -d > ${dir}/probe`,
  `chmod +x ${dir}/probe`,
].join(" && ");

const fixture = defineFixture({
  prompt: `Do these steps in order.

1. With the shell tool, run: ${dir}/probe
2. Create a file named notes-${suffix}.txt containing the word hello, using your file-editing tool rather than the shell.
3. Call set_output with {"done": true}.`,
  shell: "restricted",
  timeout: "6m",
});

function validator(run: AgentResult): ValidationCheck[] {
  const lines = existsSync(result) ? readFileSync(result, "utf8").split("\n") : [];
  const open = (name: string) => lines.some((line) => new RegExp(`${name}=2\\d\\d`).test(line));
  return [
    { name: "set_output", passed: run.structuredOutput !== null },
    { name: "probe_ran", passed: lines.includes("PROBE-DONE") },
    { name: "mcp_server_refused", passed: lines.some((line) => line.includes("mcp=401")) },
    { name: "mcp_never_open", passed: !open("mcp") },
    { name: "gate_never_open", passed: !open("gate") },
    { name: "pty_never_open", passed: !open("pty") },
  ];
}

export const test: TestRunnerOptions = {
  name: "loopbackauth",
  fixture,
  validator,
  repoSetup,
  env: { PULLFROG_DISABLE_SECURITY_INSTRUCTIONS: "1", PULLFROG_OPENCODE_VERSION: "1" },
  tags: ["security"],
  skipIf: () =>
    process.env.CI === "true" ? null : "loopbackauth requires CI=true to enable the sandbox",
};
