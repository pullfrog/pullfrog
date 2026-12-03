import type { ToolContext } from "../mcp/server.ts";
import { apiFetch } from "./apiFetch.ts";
import { log } from "./cli.ts";
import type { TodoItem } from "./todoTracking.ts";

type LinearCtx = {
  payload: Pick<ToolContext["payload"], "linearSession">;
  runId?: number | undefined;
  apiToken: string;
};

/** what the agent says in its Linear session; the server holds the workspace's token */
type LinearContent =
  | { type: "thought" | "response" | "error"; body: string }
  | { type: "action"; action: string; parameter: string };

export type LinearMessage = { author: string; body: string };

/** true for a run a Linear agent session started, which reports there instead of a GitHub thread */
export function reportsToLinear(ctx: LinearCtx): boolean {
  return !!ctx.payload.linearSession && ctx.runId !== undefined && !!ctx.apiToken;
}

async function send(ctx: LinearCtx, body: Record<string, unknown>): Promise<Response | undefined> {
  if (!reportsToLinear(ctx)) return undefined;
  try {
    const response = await apiFetch({
      path: "/api/runtime/linear",
      method: "POST",
      headers: { authorization: `Bearer ${ctx.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({ ...body, runId: String(ctx.runId) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) log.debug(`linear ${body.kind}: ${response.status}`);
    return response.ok ? response : undefined;
  } catch (error) {
    log.debug(`linear ${body.kind} failed: ${error}`);
    return undefined;
  }
}

/** the server caps a body at 20,000 characters */
const BODY_LIMIT = 20_000;

export async function postLinearActivity(ctx: LinearCtx, content: LinearContent) {
  const capped =
    "body" in content ? { ...content, body: content.body.slice(0, BODY_LIMIT) } : content;
  await send(ctx, { kind: "activity", content: capped });
}

const PLAN_STATUS = {
  pending: "pending",
  in_progress: "inProgress",
  completed: "completed",
  cancelled: "canceled",
} as const;

/** the agent's todo list, as the session's plan checklist */
export async function postLinearPlan(ctx: LinearCtx, todos: TodoItem[]) {
  const plan = todos.map((todo) => ({
    content: todo.content.slice(0, 500),
    status: PLAN_STATUS[todo.status],
  }));
  await send(ctx, { kind: "plan", plan });
}

/** prompts sent in the session since the last read; each is handed out once */
export async function readLinearInbox(ctx: LinearCtx): Promise<LinearMessage[]> {
  const response = await send(ctx, { kind: "inbox" });
  if (!response) return [];
  const data: unknown = await response.json().catch(() => null);
  if (!data || typeof data !== "object" || !("messages" in data) || !Array.isArray(data.messages)) {
    return [];
  }
  return data.messages.filter(
    (message): message is LinearMessage =>
      typeof message?.author === "string" && typeof message?.body === "string"
  );
}

/** the steering text an agent reads mid-run */
export function renderLinearMessages(messages: LinearMessage[]): string {
  const lines = messages.map((message) => `${message.author}:\n${message.body}`).join("\n\n");
  return `New message in the Linear session for this run. Take it into account before you continue:\n\n${lines}`;
}
