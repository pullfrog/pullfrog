import { describe, expect, it } from "vitest";
import { runSandboxed } from "./shell.ts";

// with CI=true these run inside the namespace sandbox, whose wrapper shell turns `kill -9 $$`
// into exit 137; outside CI node sees the signal itself. both must read the same.
describe("runSandboxed exit status", () => {
  const run = (command: string, timeout = 30_000) =>
    runSandboxed({ command, env: { PATH: process.env.PATH }, cwd: "/tmp", seal: false, timeout });

  it("reports a signal kill as 128 + the signal, not the -1 of a spawn failure", async () => {
    const result = await run("echo alive && kill -9 $$");
    expect(result).toMatchObject({ exitCode: 137, timedOut: false });
    expect(result.output).toContain("alive");
  });

  it("reports its own timeout kill as 124, not as the signal it sent", async () => {
    const result = await run("sleep 5", 300);
    expect(result).toMatchObject({ exitCode: 124, timedOut: true });
    expect(result.output).not.toContain("killed by signal");
  });
});
