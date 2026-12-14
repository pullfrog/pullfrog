import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { maskSecret } from "./secretCommands.ts";

/**
 * where a harness holds the bearer token for Pullfrog's loopback servers. configs name the variable
 * rather than carry the value, because the agent's shell can read the files they sit in.
 */
export const LOCAL_TOKEN_ENV = "PULLFROG_MCP_TOKEN";

/** a loopback server's own token: the sandbox shares the host's network, so a port admits anything the agent runs */
export function newLocalToken(): string {
  const token = randomBytes(32).toString("base64url");
  maskSecret(token);
  return token;
}

export function isAuthorized(request: IncomingMessage, token: string): boolean {
  return request.headers.authorization === `Bearer ${token}`;
}

/** a loopback MCP server and the token it takes. */
export interface McpEndpoint {
  url: string;
  token: string;
}
