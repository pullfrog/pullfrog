import type { FastMCP } from "fastmcp";
import { handleToolError } from "./shared.ts";

/** a JSON-RPC request as the SDK hands it to a handler, before any schema parses it */
type RawRequest = { params?: { name?: unknown; _meta?: Record<string, unknown> } };
type RequestHandler = (request: RawRequest, extra: unknown) => Promise<unknown>;

export const CODEX_SUBAGENT_REFUSAL =
  "subagents may not call state-changing Pullfrog tools. report what you found to the agent that spawned you, and it will act on it.";

/**
 * Whether a call came from codex's root thread. codex writes `x-codex-turn-metadata` into every
 * MCP call's `_meta` itself, and a spawned thread's carries `parent_thread_id` and
 * `thread_source: "subagent"` (probed on 0.169.1 and 0.177.3). a call without it fails closed.
 */
function fromRootThread(request: RawRequest): boolean {
  const turn = request.params?._meta?.["x-codex-turn-metadata"];
  if (typeof turn !== "object" || turn === null) return false;
  return (
    !("parent_thread_id" in turn) && !("thread_source" in turn && turn.thread_source === "subagent")
  );
}

/**
 * Refuse every mutating tool to a codex subagent, the gate the claude and opencode harnesses hold
 * in a pre-tool hook (`action/agents/subagentToolGates.ts`). codex's hooks would run repo-sourced
 * commands, so it is held here instead: each spawned thread opens its own MCP session, and
 * FastMCP passes a tool no request `_meta`, so each session's `tools/call` handler is wrapped.
 */
export function gateCodexSubagents(params: {
  server: FastMCP;
  mutating: ReadonlySet<string>;
}): void {
  params.server.on("connect", (event) => {
    // biome-ignore lint/complexity/useLiteralKeys: bracket access is how TS reaches the SDK's private map
    const handlers: Map<string, RequestHandler> = event.session.server["_requestHandlers"];
    const callTool = handlers.get("tools/call");
    if (!callTool)
      throw new Error("codex subagent gate: the MCP session registered no tools/call handler");
    handlers.set("tools/call", (request, extra) => {
      const name = request.params?.name;
      if (typeof name === "string" && params.mutating.has(name) && !fromRootThread(request)) {
        return Promise.resolve(handleToolError(CODEX_SUBAGENT_REFUSAL));
      }
      return callTool(request, extra);
    });
  });
}
