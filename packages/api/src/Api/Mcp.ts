// The MCP server's own routes: `crates/web/src/mcp.rs`. `@mergeloop/mcp` handles them; the
// message is JSON-RPC, read raw so a notification can be answered 202 with nothing.
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import { exempt, group } from "../Agent.ts";

const MCP = "The MCP server itself.";

export class McpGroup extends group(
  "mcp",
  exempt(HttpApiEndpoint.post("post", "/mcp", { success: Schema.Json }), MCP),
  /** No server-sent events: a 405, with no body. */
  exempt(HttpApiEndpoint.get("get", "/mcp"), MCP),
) {}
