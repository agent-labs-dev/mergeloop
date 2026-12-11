// How a route refuses: `ApiError` and `Refusal` of `crates/web/src/lib.rs`. Every refusal is
// plain text written for the user, with its status; a rate limit adds `Retry-After`; an internal
// error says only `internal error`. `ApiErrors`, a middleware on every route, writes them so, and
// declares one schema per status, so the typed client reads each back as its class.
//
// A refusal a daemon must tell apart (`Refusal`) rides beside the text only in process, as the
// Rust's axum extension does: the MCP server reads it from `RefusalSlot` to name it to agents.
import { type AuthError, refusalReply } from "@mergeloop/auth";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { Headers, HttpIncomingMessage, HttpServerRequest, HttpServerResponse } from "effect/http";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiError from "effect/http-api/HttpApiError";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import * as SchemaTransformation from "effect/SchemaTransformation";

/** The refusals a daemon must tell apart, because each asks something different of it. */
export type Refusal =
  /** The workspace's build lane is off: wait, and ask again later. */
  | "lane_off"
  /** The caller no longer holds the build: stop working on it. */
  | "lost"
  /** The build's issue stopped being a task before it had a PR: give it back. */
  | "cancelled"
  /** The build went unheard too long: heartbeat it, then ask again. */
  | "unheard"
  /** GitHub says the caller may not push to the repo: give the build back. */
  | "may_not_push"
  /** The build's PR merged: report it merged. */
  | "merged"
  /** A person closed the build's PR without merging it: release the build as stuck. */
  | "closed";

/** `Refusal::status`: `may_not_push` is a 403, every other a 409. */
export const refusalStatus = (r: Refusal): 403 | 409 => (r === "may_not_push" ? 403 : 409);

interface Fields {
  readonly message: string;
  readonly refusal?: Refusal | undefined;
}

const statusOf: Record<string, number> = {};

const make = <const Tag extends string>(tag: Tag, status: number) => {
  statusOf[tag] = status;
  return Data.TaggedError(tag)<Fields>;
};

/** 400: `ApiError::bad_request`. */
export class BadRequest extends make("BadRequest", 400) {}
/** 401. */
export class Unauthorized extends make("Unauthorized", 401) {}
/** 403, and the refusal `may_not_push`. */
export class Forbidden extends make("Forbidden", 403) {}
/** 404. */
export class NotFound extends make("NotFound", 404) {}
/** 405. */
export class MethodNotAllowed extends make("MethodNotAllowed", 405) {}
/** 409, and every refusal but `may_not_push`. */
export class Conflict extends make("Conflict", 409) {}
/** 413: a body past its route's limit. */
export class PayloadTooLarge extends make("PayloadTooLarge", 413) {}
/** 415: a body that is not JSON. */
export class UnsupportedMediaType extends make("UnsupportedMediaType", 415) {}
/** 422: a JSON body of the wrong shape. */
export class Unprocessable extends make("Unprocessable", 422) {}
/** 429. With `retryAfterSecs`, how long until the caller may ask again, in `Retry-After`. */
export class TooManyRequests extends Data.TaggedError("TooManyRequests")<{
  readonly message: string;
  readonly retryAfterSecs?: number | undefined;
}> {}
statusOf.TooManyRequests = 429;
/** 500: says only `internal error`; `message` is for the log. */
export class Internal extends make("Internal", 500) {}
/**
 * 501: a route whose handler is not ported yet. The Rust never answers it; it goes once every
 * group's handlers are.
 */
export class NotImplemented extends make("NotImplemented", 501) {}
/** 502: a provider MergeLoop called failed, as ChatGPT's sign-in or Stripe. */
export class BadGateway extends make("BadGateway", 502) {}

/**
 * 503. With `retryAfterSecs`, `ApiError::GitHubLimited`: GitHub's rate limit is used up for that
 * long, said in `Retry-After`. Without, `ApiError::Status(503, …)`, which says no wait.
 */
export class Unavailable extends Data.TaggedError("Unavailable")<{
  readonly message: string;
  readonly retryAfterSecs?: number | undefined;
}> {}
statusOf.Unavailable = 503;

export type ApiError =
  | BadRequest
  | Unauthorized
  | Forbidden
  | NotFound
  | MethodNotAllowed
  | Conflict
  | PayloadTooLarge
  | UnsupportedMediaType
  | Unprocessable
  | TooManyRequests
  | Internal
  | NotImplemented
  | BadGateway
  | Unavailable;

/** A refusal of a kind a daemon tells apart: `ApiError::Refused`. */
export const refused = (refusal: Refusal, message: string): Forbidden | Conflict =>
  refusalStatus(refusal) === 403
    ? new Forbidden({ message, refusal })
    : new Conflict({ message, refusal });

/** A refusal with a status: `ApiError::Status`; a 429's or a 503's `Retry-After` with it. */
export const withStatus = (status: number, message: string, retryAfterSecs?: number): ApiError => {
  switch (status) {
    case 400:
      return new BadRequest({ message });
    case 401:
      return new Unauthorized({ message });
    case 403:
      return new Forbidden({ message });
    case 404:
      return new NotFound({ message });
    case 405:
      return new MethodNotAllowed({ message });
    case 409:
      return new Conflict({ message });
    case 413:
      return new PayloadTooLarge({ message });
    case 415:
      return new UnsupportedMediaType({ message });
    case 422:
      return new Unprocessable({ message });
    case 429:
      return new TooManyRequests(
        retryAfterSecs === undefined ? { message } : { message, retryAfterSecs },
      );
    case 501:
      return new NotImplemented({ message });
    case 502:
      return new BadGateway({ message });
    case 503:
      return new Unavailable(
        retryAfterSecs === undefined ? { message } : { message, retryAfterSecs },
      );
    default:
      return new Internal({ message });
  }
};

/**
 * An `AuthError` of `@mergeloop/auth` as the route answers it at `nowMs`: a rate limit's text and
 * `Retry-After` are auth's own.
 */
export const fromAuth = (e: AuthError, nowMs: number): Effect.Effect<ApiError> => {
  switch (e._tag) {
    case "AuthRefused":
      return Effect.succeed(withStatus(e.status, e.message, e.retryAfterSecs));
    case "AuthInternal":
      return Effect.succeed(new Internal({ message: e.reason }));
    case "AuthLimited":
      return Effect.map(refusalReply(e, nowMs), (reply) =>
        reply._tag === "Text"
          ? new Unavailable({
              message: reply.body,
              retryAfterSecs: Number(reply.headers["retry-after"] ?? "1"),
            })
          : new Internal({ message: "a rate limit answered as no text" }),
      );
  }
};

export const isApiError = (u: unknown): u is ApiError =>
  typeof u === "object" && u !== null && "_tag" in u && (u._tag as string) in statusOf;

/** The status a refusal answers with. */
export const statusOfError = (e: ApiError): number => statusOf[e._tag] ?? 500;

/** The text a refusal answers with: an internal error's reason stays in the log. */
export const textOf = (e: ApiError): string =>
  e._tag === "Internal" ? "internal error" : e.message;

/** The response `ApiError::into_response` writes. */
export const toResponse = (e: ApiError): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(textOf(e), {
    status: statusOfError(e),
    // Whole seconds, at least 1: `wait.as_secs().max(1)`.
    headers:
      (e._tag === "Unavailable" || e._tag === "TooManyRequests") && e.retryAfterSecs !== undefined
        ? { "retry-after": String(Math.max(1, Math.floor(e.retryAfterSecs))) }
        : {},
  });

/** Where the route's refusal kind is left for the one who called it in process: MCP. */
export class RefusalSlot extends Context.Service<
  RefusalSlot,
  { readonly set: (refusal: Refusal) => void }
>()("@mergeloop/api/RefusalSlot") {}

/** The class's schema on the wire: its text, with its status. */
const text = <E extends Fields>(
  status: number,
  is: (u: unknown) => u is E,
  build: (message: string) => E,
): Schema.Codec<E, string> =>
  Schema.String.pipe(
    Schema.decodeTo(
      Schema.declare(is),
      SchemaTransformation.transform({ decode: build, encode: (e: E) => e.message }),
    ),
    HttpApiSchema.status(status),
    HttpApiSchema.asText(),
  ) as unknown as Schema.Codec<E, string>;

const schemaOf = <E extends Fields>(
  cls: new (fields: Fields) => E,
  status: number,
): Schema.Codec<E, string> =>
  text(
    status,
    (u): u is E => u instanceof cls,
    (message) => new cls({ message }),
  );

export const BadRequestText = schemaOf(BadRequest, 400);
export const UnauthorizedText = schemaOf(Unauthorized, 401);
export const ForbiddenText = schemaOf(Forbidden, 403);
export const NotFoundText = schemaOf(NotFound, 404);
export const MethodNotAllowedText = schemaOf(MethodNotAllowed, 405);
export const ConflictText = schemaOf(Conflict, 409);
export const PayloadTooLargeText = schemaOf(PayloadTooLarge, 413);
export const UnsupportedMediaTypeText = schemaOf(UnsupportedMediaType, 415);
export const UnprocessableText = schemaOf(Unprocessable, 422);
export const TooManyRequestsText = schemaOf(TooManyRequests, 429);
export const InternalText = schemaOf(Internal, 500);
export const NotImplementedText = schemaOf(NotImplemented, 501);
export const BadGatewayText = schemaOf(BadGateway, 502);
/** The client reads a 503 back without its `Retry-After`. */
export const UnavailableText: Schema.Codec<Unavailable, string> = text(
  503,
  (u): u is Unavailable => u instanceof Unavailable,
  (message) => new Unavailable({ message }),
) as unknown as Schema.Codec<Unavailable, string>;

/** Every refusal's schema, as each route declares them. */
export const ErrorSchemas = [
  BadRequestText,
  UnauthorizedText,
  ForbiddenText,
  NotFoundText,
  MethodNotAllowedText,
  ConflictText,
  PayloadTooLargeText,
  UnsupportedMediaTypeText,
  UnprocessableText,
  TooManyRequestsText,
  InternalText,
  NotImplementedText,
  BadGatewayText,
  UnavailableText,
] as const;

/** The kind of body a route's extractor reads, as axum's `Json`, `Option<Json>` and `Form` do. */
type BodyRule = "json" | "optionalJson" | "form" | undefined;

const ruleOf = (endpoint: HttpApiEndpoint.Top): BodyRule => {
  const payload = [...endpoint.payload.values()][0];
  if (payload === undefined || endpoint.method === "GET") return undefined;
  if (payload.encoding._tag === "FormUrlEncoded") return "form";
  if (payload.encoding._tag !== "Json") return undefined;
  // An optional body is one of whose schemas reads no body: JSON's codec reads none as `null`.
  const none = (ast: SchemaAST.AST): boolean => {
    const encoded = SchemaAST.toEncoded(ast);
    return (
      SchemaAST.isNull(encoded) ||
      SchemaAST.isUndefined(encoded) ||
      (SchemaAST.isUnion(encoded) && encoded.types.some((t) => none(t)))
    );
  };
  return payload.schemas.some((schema) => none(schema.ast)) ? "optionalJson" : "json";
};

/** A content type's `type/subtype`, lowercased, as the `mime` crate reads it. */
/** RFC 7230's `tchar`, as the `mime` crate's `is_token` reads a type, a subtype or a name. */
const isToken = (c: string): boolean => /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/.test(c);

/**
 * A content type as the `mime` crate (0.3) parses it, which axum's `json_content_type` asks:
 * `type/subtype`, each of token characters and no whitespace, the subtype's suffix after its last
 * `+` but its first character, then `;`-separated `name=value` parameters. `None` where `mime`
 * fails. Lowercased, as `mime` keeps it.
 */
export const parseMime = (
  s: string,
):
  | { readonly type: string; readonly subtype: string; readonly suffix: string | undefined }
  | undefined => {
  const slash = s.indexOf("/");
  if (slash <= 0 || ![...s.slice(0, slash)].every(isToken)) return undefined;
  const start = slash + 1;
  let i = start;
  let plus: number | undefined;
  for (; i < s.length; i++) {
    const c = s[i] as string;
    if (c === "+" && i > start) plus = i;
    else if (c === ";" && i > start) break;
    else if (!isToken(c)) return undefined;
  }
  // Parameters: `;`, spaces before a name, `name=` of tokens, a token or a quoted value.
  let j = i;
  while (j < s.length) {
    j++;
    while (s[j] === " ") j++;
    if (j >= s.length) break;
    const name = j;
    while (j < s.length && isToken(s[j] as string)) j++;
    if (s[j] !== "=" || j === name) return undefined;
    j++;
    if (s[j] === '"') {
      j++;
      while (j < s.length && s[j] !== '"') {
        const code = (s[j] as string).charCodeAt(0);
        if (code <= 31 || code === 127) return undefined;
        j++;
      }
      if (s[j] !== '"') return undefined;
      j++;
    } else {
      while (j < s.length && isToken(s[j] as string)) j++;
    }
    if (j < s.length && s[j] !== ";") return undefined;
  }
  const lower = s.slice(0, i).toLowerCase();
  return {
    type: lower.slice(0, slash),
    subtype: lower.slice(start),
    suffix: plus === undefined ? undefined : lower.slice(plus + 1),
  };
};

/** axum's `json_content_type`: an `application/json`, or any `application/<x>+json`. */
export const isJsonContentType = (contentType: string | undefined): boolean => {
  if (contentType === undefined) return false;
  const mime = parseMime(contentType);
  return (
    mime !== undefined &&
    mime.type === "application" &&
    (mime.subtype === "json" || mime.suffix === "json")
  );
};

/**
 * axum's `has_content_type` for `Form`: the header starts with `application/x-www-form-urlencoded`,
 * byte for byte, as it reads it: case and what follows are not looked at.
 */
export const isFormContentType = (contentType: string | undefined): boolean =>
  contentType?.startsWith("application/x-www-form-urlencoded") === true;

export const JSON_CONTENT_TYPE = "Expected request with `Content-Type: application/json`";

/**
 * A body that is no JSON: axum's prefix, then words of its own. V8's parse error quotes the
 * body's first characters, which may be a key sent as bare text, so it is never answered. The
 * Rust's detail is serde's position; this differs on purpose.
 */
export const JSON_SYNTAX = "Failed to parse the request body as JSON: the body is not valid JSON";
export const FORM_CONTENT_TYPE =
  "Form requests must have `Content-Type: application/x-www-form-urlencoded`";

/**
 * A request axum's extractors would refuse, as they word it: a path that does not parse, a query
 * that does not, a body of the wrong shape. The detail after the prefix is Effect's.
 */
export const rejection = (
  e: HttpApiError.HttpApiSchemaError,
  endpoint: HttpApiEndpoint.Top,
): ApiError => {
  const detail = e.cause.message;
  switch (e.kind) {
    case "Params":
      return new BadRequest({ message: `Invalid URL: ${detail}` });
    case "Query":
      return new BadRequest({ message: `Failed to deserialize query string: ${detail}` });
    case "Payload":
      return ruleOf(endpoint) === "form"
        ? new Unprocessable({ message: `Failed to deserialize form body: ${detail}` })
        : new Unprocessable({
            message: `Failed to deserialize the JSON body into the target type: ${detail}`,
          });
    default:
      return new Internal({ message: `${e.kind}: ${detail}` });
  }
};

/**
 * What axum's body extractor answers before the handler runs: the content type it needs (415),
 * and JSON that does not parse (400). A request it would let through goes on; one to an
 * `Option<Json>` route with no content type goes on with no body, which axum reads as `None`.
 */
const BUFFER = "Failed to buffer the request body: length limit exceeded";

/**
 * The request's body, as axum buffers it: past the route's limit (`MaxBodySize`, which
 * `BodyLimit` sets) a 413, as `LengthLimitError` answers. A body that cannot be read at all is a
 * defect, as a broken connection is.
 */
export const bodyText = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<string, PayloadTooLarge> =>
  Effect.catch(request.text, (e) =>
    e.reason._tag === "RequestParseError" && e.reason.reason === "BodyTooLarge"
      ? Effect.fail(new PayloadTooLarge({ message: BUFFER }))
      : Effect.die(e),
  );

/**
 * The request, its content type the one Effect's decoder looks its codec up by, everything else
 * the client sent kept: before any read, so the body this instance reads is the one it caches.
 */
const withContentType = (request: HttpServerRequest.HttpServerRequest, type: string) =>
  request.modify({ headers: Headers.set(request.headers, "content-type", type) });

/**
 * What axum's body extractor answers before the handler runs: the content type it needs (415),
 * a body past its limit (413), JSON that does not parse (400). A request it lets through goes on
 * as the client sent it, but for its content type, which Effect's decoder must read as JSON's. It
 * changes with the request's own `modify`, before the body is first read, so the client's
 * address, protocol and URL stay, and the decoder reads the body this read cached.
 */
const checkBody = <E, R>(
  endpoint: HttpApiEndpoint.Top,
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.gen(function* () {
    const rule = ruleOf(endpoint);
    if (rule === undefined) return yield* next;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const contentType = request.headers["content-type"];
    if (rule === "form") {
      if (!isFormContentType(contentType)) {
        return HttpServerResponse.text(FORM_CONTENT_TYPE, { status: 415 });
      }
      const form = withContentType(request, "application/x-www-form-urlencoded");
      yield* bodyText(form);
      return yield* Effect.provideService(next, HttpServerRequest.HttpServerRequest, form);
    }
    // `Option<Json<T>>` with no content type is `None`: the decoder reads an empty body as it.
    // Differs: a body sent with no content type is read here, where axum ignores it; the
    // request is not rebuilt to drop it, so what the client sent stays as sent.
    const optionalNone = contentType === undefined && rule === "optionalJson";
    if (!optionalNone && !isJsonContentType(contentType)) {
      return HttpServerResponse.text(JSON_CONTENT_TYPE, { status: 415 });
    }
    const json = withContentType(request, "application/json");
    const text = yield* bodyText(json);
    if (!optionalNone) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return HttpServerResponse.text(JSON_SYNTAX, { status: 400 });
      }
      // `Option<Json<T>>` given a body reads a `T` from it: `null` is no struct.
      if (parsed === null && rule === "optionalJson") {
        return yield* new Unprocessable({
          message:
            "Failed to deserialize the JSON body into the target type: Expected an object, got null",
        });
      }
    }
    return yield* Effect.provideService(next, HttpServerRequest.HttpServerRequest, json);
  });

/** How large a route's body may be: `DefaultBodyLimit`, 2 MiB unless the route says. */
export const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;

/** A route's own body limit, as `DefaultBodyLimit::max` sets one, as GitHub's webhook's 25 MiB. */
export class MaxBodyBytes extends Context.Service<MaxBodyBytes, number>()(
  "@mergeloop/api/MaxBodyBytes",
) {}

/**
 * Every route's body limit, outermost, so nothing reads a body past it: the route's own
 * (`MaxBodyBytes`), else axum's default.
 */
export class BodyLimit extends HttpApiMiddleware.Service<BodyLimit>()("@mergeloop/api/BodyLimit") {
  static readonly layer: Layer.Layer<BodyLimit> = Layer.succeed(BodyLimit, (httpEffect, options) =>
    Effect.provideService(
      httpEffect,
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(
        BigInt(
          Option.getOrElse(
            Context.getOption(options.endpoint.annotations, MaxBodyBytes),
            () => DEFAULT_BODY_LIMIT,
          ),
        ),
      ),
    ),
  );
}

/**
 * A route's body extractor, before its handler: on every route that reads a body, inside
 * `CallerMiddleware`, as axum runs `Json` and `Form` after `Caller`, so a request with no caller
 * is refused for that first.
 */
export class Body extends HttpApiMiddleware.Service<Body>()("@mergeloop/api/Body", {
  error: [PayloadTooLargeText, UnprocessableText],
}) {
  static readonly layer: Layer.Layer<Body> = Layer.succeed(Body, (httpEffect, options) =>
    checkBody(options.endpoint, httpEffect),
  );
}

/**
 * Every route's refusals: a handler's `ApiError`, or a request axum would refuse, answered as
 * the Rust answers them. The kind of a refusal goes to `RefusalSlot`, when one is provided.
 */
export class ApiErrors extends HttpApiMiddleware.Service<ApiErrors>()("@mergeloop/api/ApiErrors", {
  error: ErrorSchemas,
}) {
  static readonly layer: Layer.Layer<ApiErrors> = Layer.succeed(ApiErrors, (httpEffect, options) =>
    Effect.catch(httpEffect, (e: unknown) => {
      const error = HttpApiError.HttpApiSchemaError.is(e) ? rejection(e, options.endpoint) : e;
      if (!isApiError(error)) return Effect.fail(e as never);
      return Effect.gen(function* () {
        if (error._tag === "Internal") {
          yield* Effect.logError("internal error").pipe(
            Effect.annotateLogs({ error: error.message }),
          );
        }
        if ("refusal" in error && error.refusal !== undefined) {
          const slot = yield* Effect.serviceOption(RefusalSlot);
          if (Option.isSome(slot)) slot.value.set(error.refusal);
        }
        return toResponse(error);
      });
    }),
  );
}
