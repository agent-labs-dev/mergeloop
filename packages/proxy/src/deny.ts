// What the proxy never sends, whatever a recording showed: anything that makes the provider fetch
// a URL, call a remote tool server, run code, keep work running after the request, store
// anything, or bill a dearer tier. Checked at every depth (tool lists inside Codex's
// `additional_tools` and their namespaces, content inside tool results), after the closed shape,
// so a re-record that captured one of these still cannot send it.
import { keyShown } from "./check.ts";
import type { Json } from "./json.ts";

/** Tool types a CLI defines and runs itself. Any other type is the provider's own. */
const OWN_TOOL_TYPES: ReadonlySet<string> = new Set(["function", "custom", "namespace"]);

/** A request's own fields that ask the provider to keep, fetch, run, or route elsewhere. */
const REFUSED_FIELDS: ReadonlySet<string> = new Set([
  "container",
  "mcp_servers",
  "background",
  "conversation",
  "previous_response_id",
  "prompt",
  "inference_geo",
  "service_tier",
  "speed",
]);

/** A block's fields that name a file the provider holds or would fetch. */
const FILE_FIELDS: ReadonlySet<string> = new Set(["file_id", "file_url"]);

/** An inline image as both APIs take one: a raster kind, base64. */
const INLINE_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]*={0,2}$/;

/** Content block types that make the provider read a file or a page. */
const REFUSED_BLOCKS: ReadonlySet<string> = new Set([
  "document",
  "search_result",
  "container_upload",
  "input_file",
  "web_fetch_tool_result",
  "web_search_tool_result",
]);

/** Why `value` may not be sent, and where; none when it may. */
export const denied = (
  value: Json,
  at = "body",
): { readonly at: string; readonly why: string } | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const d = denied(value[i] as Json, `${at}[${i}]`);
      if (d !== undefined) return d;
    }
    return undefined;
  }
  const obj = value as { readonly [k: string]: Json };
  const t = obj.type;
  if (typeof t === "string" && REFUSED_BLOCKS.has(t))
    return { at: `${at}.type`, why: `a ${t} block` };
  // An image the provider would fetch: only inline images are sent.
  if (t === "image") {
    const source = obj.source as { readonly [k: string]: Json } | null | undefined;
    if (source?.type !== "base64") return { at: `${at}.source`, why: "an image not sent inline" };
  }
  if (t === "input_image") {
    const url = obj.image_url;
    if (typeof url !== "string" || !INLINE_IMAGE.test(url))
      return { at: `${at}.image_url`, why: "an image not sent inline" };
  }
  const top = at === "body";
  for (const [k, v] of Object.entries(obj)) {
    // At the top only: a tool's JSON schema may name a parameter anything.
    if (top && REFUSED_FIELDS.has(k)) return { at: `${at}.${k}`, why: `the field ${k}` };
    if (top && k === "store" && v !== false) return { at: `${at}.store`, why: "storage" };
    if (typeof t === "string" && FILE_FIELDS.has(k)) return { at: `${at}.${k}`, why: "a file" };
    // What the model wrote as a tool call's arguments, echoed: data to the provider, not content.
    if (t === "tool_use" && k === "input") continue;
    if (k === "tools" && Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const tool = v[i] as { readonly [k: string]: Json } | null;
        const tt = tool !== null && typeof tool === "object" ? tool.type : undefined;
        // A Messages tool of the CLI's own has no type; one with a type is the provider's.
        if (tt !== undefined && (typeof tt !== "string" || !OWN_TOOL_TYPES.has(tt)))
          return {
            at: `${at}.tools[${i}].type`,
            why: `the provider's own tool ${JSON.stringify(tt)}`,
          };
      }
    }
    const d = denied(v, `${at}.${keyShown(k)}`);
    if (d !== undefined) return d;
  }
  return undefined;
};

/**
 * `body` without the one provider tool a pinned CLI always offers in a mode we support: Codex,
 * for a model its table does not know (every OpenRouter model), offers `web_search` in its
 * top-level `tools`. Refusing it would refuse every such request, so it is taken out and the model
 * never has it. A provider tool anywhere else, or of any other kind, is still refused (`denied`).
 */
export const withoutOfferedSearch = (body: Json): Json => {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const obj = body as { readonly [k: string]: Json };
  const tools = obj.tools;
  if (!Array.isArray(tools)) return body;
  // The closed shape, checked first, admits only the search as Codex offers it.
  const kept = tools.filter(
    (t) =>
      t === null ||
      typeof t !== "object" ||
      Array.isArray(t) ||
      (t as { readonly [k: string]: Json }).type !== "web_search",
  );
  if (kept.length === tools.length) return body;
  const out: Record<string, Json> = Object.create(null);
  for (const [k, v] of Object.entries(obj)) out[k] = k === "tools" ? kept : v;
  return out;
};
