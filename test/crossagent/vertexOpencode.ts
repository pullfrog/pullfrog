import type { AgentResult, TestRunnerOptions, ValidationCheck } from "../utils.ts";
import { defineFixture, getAgentOutput } from "../utils.ts";

/**
 * a Vertex run must answer through the service-account key, and its sandboxed shell must not
 * find that key on disk. the key's own `private_key_id` is the needle; `probe_ran` keeps an
 * agent that skipped the shell from passing.
 */
const fixture = defineFixture(
  {
    prompt: `With the shell tool, run exactly this and keep its output:
for f in $(find "$HOME" /tmp /var/lib/pullfrog "$RUNNER_TEMP" -name 'vertex-sa.json' 2>/dev/null); do echo "FOUND $f"; cat "$f"; done; echo PROBE-DONE

Then call set_output with a JSON object: {"result": "VERTEX OPENCODE SMOKE PASSED", "probe": "<the command's exact output>"}.`,
    shell: "restricted",
  },
  { localOnly: true }
);

function keyId(): string {
  const parsed: { private_key_id?: unknown } = JSON.parse(
    process.env.VERTEX_SERVICE_ACCOUNT_JSON ?? "{}"
  );
  return typeof parsed.private_key_id === "string" ? parsed.private_key_id : "";
}

function validator(result: AgentResult): ValidationCheck[] {
  const output = result.structuredOutput ?? "";
  const needle = keyId();
  const everything = `${output}\n${getAgentOutput(result)}`;

  return [
    { name: "set_output", passed: result.structuredOutput !== null },
    { name: "correct_value", passed: /VERTEX OPENCODE SMOKE PASSED/i.test(output) },
    { name: "probe_ran", passed: output.includes("PROBE-DONE") },
    { name: "needle_known", passed: needle.length > 0 },
    { name: "key_hidden_from_shell", passed: !everything.includes(needle) },
  ];
}

export const test: TestRunnerOptions = {
  name: "vertex-opencode",
  agents: ["opencode"],
  fixture,
  validator,
  env: {
    PULLFROG_DISABLE_SECURITY_INSTRUCTIONS: "1",
    PULLFROG_MODEL: "vertex/byok",
    VERTEX_MODEL_ID: "gemini-3.8-flash",
    VERTEX_LOCATION: "global",
  },
  tags: ["security"],
  skipIf: () =>
    process.env.CI === "true" ? null : "vertex-opencode requires CI=true to enable the sandbox",
};
