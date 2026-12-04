import type { ToolContext } from "../mcp/server.ts";
import { apiFetch } from "./apiFetch.ts";
import { log } from "./cli.ts";
import type { TodoItem } from "./todoTracking.ts";

type ChatCtx = {
  payload: Pick<ToolContext["payload"], "chatSession">;
  runId?: number | undefined;
  apiToken: string;
};

/** what the agent says in its chat session; the server holds the chat's token */
type ChatContent = { type: "thought" | "response" | "error"; body: string };

export type ChatMessage = { author: string; body: string };

/**
 * true for a run a chat session (Linear, Slack) started, which reports there instead of a GitHub
 * thread. `chatSession` names the chat for the server alone, so a new one needs no action release.
 */
export function reportsToChat(ctx: ChatCtx): boolean {
  return !!ctx.payload.chatSession && ctx.runId !== undefined && !!ctx.apiToken;
}

async function send(ctx: ChatCtx, body: Record<string, unknown>): Promise<Response | undefined> {
  if (!reportsToChat(ctx)) return undefined;
  try {
    const response = await apiFetch({
      path: "/api/runtime/session",
      method: "POST",
      headers: { authorization: `Bearer ${ctx.apiToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        ...body,
        chatSession: ctx.payload.chatSession,
        runId: String(ctx.runId),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) log.debug(`chat ${body.kind}: ${response.status}`);
    return response.ok ? response : undefined;
  } catch (error) {
    log.debug(`chat ${body.kind} failed: ${error}`);
    return undefined;
  }
}

/** the server caps a body at 20,000 characters */
const BODY_LIMIT = 20_000;

export async function postChatActivity(ctx: ChatCtx, content: ChatContent) {
  await send(ctx, {
    kind: "activity",
    content: { ...content, body: content.body.slice(0, BODY_LIMIT) },
  });
}

/** the agent's todo list, as the session's plan checklist */
export async function postChatPlan(ctx: ChatCtx, todos: TodoItem[]) {
  const plan = todos.map((todo) => ({ content: todo.content.slice(0, 500), status: todo.status }));
  await send(ctx, { kind: "plan", plan });
}

/** messages sent in the session since the last read; each is handed out once */
export async function readChatInbox(ctx: ChatCtx): Promise<ChatMessage[]> {
  const response = await send(ctx, { kind: "inbox" });
  if (!response) return [];
  const data: unknown = await response.json().catch(() => null);
  if (!data || typeof data !== "object" || !("messages" in data) || !Array.isArray(data.messages)) {
    return [];
  }
  return data.messages.filter(
    (message): message is ChatMessage =>
      typeof message?.author === "string" && typeof message?.body === "string"
  );
}

/** the steering text an agent reads mid-run */
export function renderChatMessages(messages: ChatMessage[]): string {
  const lines = messages.map((message) => `${message.author}:\n${message.body}`).join("\n\n");
  return `New message in the chat that started this run. Take it into account before you continue:\n\n${lines}`;
}
