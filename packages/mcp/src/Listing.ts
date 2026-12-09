// Each tool as `tools/list` shows it, derived from its route: `Tool::listing` of
// `crates/web/src/routes.rs`. Its arguments are the route's path parameters, as `PATH_ARGS` names
// them, then the fields of its query (a GET) or its JSON body, or the one argument that is the
// whole body. Each argument's JSON type, and whether it is required, are read off the endpoint's
// own schemas; only the descriptions come from the route's annotation.
import { PATH_ARGS, type PathArg, type Tool } from "@mergeloop/api";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as SchemaAST from "effect/SchemaAST";

/** An argument's JSON Schema, before its description. */
export type ArgType =
  | { readonly type: "integer" }
  | { readonly type: "number" }
  | { readonly type: "string" }
  | { readonly type: "boolean" }
  | { readonly type: "object" }
  | { readonly type: "string"; readonly enum: ReadonlyArray<string> };

/** One argument of a tool. */
export interface Arg {
  readonly name: string;
  readonly schema: ArgType;
  readonly description: string;
  readonly required: boolean;
}

/** A path parameter's argument, in the order the path has them: `:name` goes with `:owner`. */
export const pathArgs = (endpoint: HttpApiEndpoint.Top): ReadonlyArray<PathArg> =>
  endpoint.path
    .split("/")
    .flatMap((segment) => (segment.startsWith(":") ? [segment.slice(1)] : []))
    .filter((param) => param !== "name")
    .map((param) => {
      const arg = PATH_ARGS.find((a) => a.param === param);
      if (arg === undefined) throw new Error(`no argument for :${param} of ${endpoint.path}`);
      return arg;
    });

const isInt = (ast: SchemaAST.AST): boolean =>
  (ast.checks ?? []).some(function hasInt(check: unknown): boolean {
    const c = check as {
      readonly annotations?: { readonly representation?: { readonly id?: string } };
      readonly checks?: ReadonlyArray<unknown>;
    };
    return (
      c.annotations?.representation?.id === "effect/schema/isInt" || (c.checks ?? []).some(hasInt)
    );
  });

/** The JSON type of a decoded value, `null` aside: what an agent passes. */
export const argType = (schema: SchemaAST.AST): ArgType => {
  const ast = SchemaAST.toType(schema);
  if (SchemaAST.isUnion(ast)) {
    // `null`, and `OutOfRange` (a number past what JavaScript holds, a declaration), are no type
    // an agent passes.
    const members = ast.types.filter(
      (t) => !SchemaAST.isNull(t) && !SchemaAST.isUndefined(t) && !SchemaAST.isDeclaration(t),
    );
    if (members.length === 1 && members[0] !== undefined) return argType(members[0]);
    const literals = members.flatMap((t) =>
      SchemaAST.isLiteral(t) && typeof t.literal === "string" ? [t.literal] : [],
    );
    if (literals.length === members.length) return { type: "string", enum: literals };
    throw new Error(`no JSON type for a union of ${members.map((t) => t._tag).join(", ")}`);
  }
  if (SchemaAST.isLiteral(ast) && typeof ast.literal === "string") {
    return { type: "string", enum: [ast.literal] };
  }
  if (SchemaAST.isNumber(ast)) return isInt(ast) ? { type: "integer" } : { type: "number" };
  if (SchemaAST.isString(ast)) return { type: "string" };
  if (SchemaAST.isBoolean(ast)) return { type: "boolean" };
  if (SchemaAST.isObjects(ast)) return { type: "object" };
  throw new Error(`no JSON type for ${ast._tag}`);
};

/** A struct's fields, in their order, and whether each may be left out. */
const fieldsOf = (
  schema: SchemaAST.AST,
): ReadonlyArray<{
  readonly name: string;
  readonly ast: SchemaAST.AST;
  readonly optional: boolean;
}> => {
  const type = SchemaAST.toType(schema);
  // A body the route may go without, as `Option<Json<…>>`: its fields are still the arguments.
  const ast = SchemaAST.isUnion(type)
    ? (type.types.find((t) => !SchemaAST.isUndefined(t)) ?? type)
    : type;
  if (!SchemaAST.isObjects(ast)) throw new Error(`not a struct: ${ast._tag}`);
  return ast.propertySignatures.map((p) => ({
    name: String(p.name),
    ast: p.type,
    optional: p.type.context?.isOptional === true,
  }));
};

/** The schema of the route's own arguments: its query for a GET, else its JSON body. */
export const ownSchema = (endpoint: HttpApiEndpoint.Top): SchemaAST.AST | undefined => {
  if (endpoint.method === "GET") return endpoint.query?.ast;
  const json = [...endpoint.payload.values()][0];
  return json?.schemas[0]?.ast;
};

/** `Route::takes_repo`: a repo names the workspace, in the path or as an argument. */
export const takesRepo = (endpoint: HttpApiEndpoint.Top, tool: Tool): boolean =>
  endpoint.path.includes(":owner") ||
  (tool.body === undefined && ownArgs(endpoint, tool).some((a) => a.name === "repo"));

/** The route's own arguments, in its schema's order. */
export const ownArgs = (endpoint: HttpApiEndpoint.Top, tool: Tool): ReadonlyArray<Arg> => {
  const own = ownSchema(endpoint);
  if (tool.body !== undefined) {
    if (own === undefined) throw new Error(`${tool.name}: a body argument, and no body`);
    return [
      {
        name: tool.body.name,
        schema: argType(own),
        description: tool.body.description,
        required: true,
      },
    ];
  }
  if (own === undefined) return [];
  return fieldsOf(own)
    .filter((f) => !tool.unlisted.includes(f.name))
    .map((f) => {
      const description = tool.args[f.name];
      if (description === undefined) throw new Error(`${tool.name}: no description of ${f.name}`);
      return { name: f.name, schema: argType(f.ast), description, required: !f.optional };
    });
};

/** Every argument of the tool: the path's, then its own. */
export const args = (endpoint: HttpApiEndpoint.Top, tool: Tool): ReadonlyArray<Arg> => {
  const repo = takesRepo(endpoint, tool);
  const params = endpoint.params === undefined ? [] : fieldsOf(endpoint.params.ast);
  const path = pathArgs(endpoint).map((p) => {
    const field = params.find((f) => f.name === p.param);
    if (field === undefined) throw new Error(`${tool.name}: no schema for :${p.param}`);
    return {
      name: p.name,
      schema: argType(field.ast),
      description: p.description,
      // The repo names the workspace.
      required: !(p.param === "id" && repo),
    };
  });
  return [...path, ...ownArgs(endpoint, tool)];
};

/** The tool as `tools/list` shows it, keys as serde_json writes them: sorted. */
export const listing = (endpoint: HttpApiEndpoint.Top, tool: Tool): unknown => {
  const all = args(endpoint, tool);
  const properties: Record<string, unknown> = {};
  for (const arg of all) properties[arg.name] = { ...arg.schema, description: arg.description };
  const annotations =
    tool.effect === "reads"
      ? { readOnlyHint: true }
      : { readOnlyHint: false, destructiveHint: tool.effect === "destroys" };
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: {
      type: "object",
      properties,
      required: all.filter((a) => a.required).map((a) => a.name),
    },
    annotations,
  };
};
