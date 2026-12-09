// How a route refuses: `ApiError` and `Refusal` of `crates/web/src/lib.rs`. Every refusal is
// plain text written for the user, with its status; a rate limit adds `Retry-After`; an internal
// error says only `internal error`. `ApiErrors`, a middleware on every route, writes them so, and
// declares one schema per status, so the typed client reads each back as its class.
//
// A refusal a daemon must tell apart (`Refusal`) rides beside the text only in process, as the
// Rust's axum extension does: the MCP server reads it from `RefusalSlot` to name it to agents.
import { type AuthError, refusalReply } from "@mergeloop/auth";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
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
/** 415: a body that is not JSON. */
export class UnsupportedMediaType extends make("UnsupportedMediaType", 415) {}
/** 422: a JSON body of the wrong shape. */
export class Unprocessable extends make("Unprocessable", 422) {}
/** 429. */
export class TooManyRequests extends make("TooManyRequests", 429) {}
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

/** A refusal with a status: `ApiError::Status`. */
export const withStatus = (status: number, message: string): ApiError => {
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
    case 415:
      return new UnsupportedMediaType({ message });
    case 422:
      return new Unprocessable({ message });
    case 429:
      return new TooManyRequests({ message });
    case 501:
      return new NotImplemented({ message });
    case 502:
      return new BadGateway({ message });
    case 503:
      return new Unavailable({ message });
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
      return Effect.succeed(withStatus(e.status, e.message));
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
      e._tag === "Unavailable" && e.retryAfterSecs !== undefined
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
  const encoded = SchemaAST.toEncoded(payload.schemas[0]?.ast ?? SchemaAST.unknown);
  // An optional body is `UndefinedOr`, which JSON's codec writes as `null`.
  return SchemaAST.isUnion(encoded) &&
    encoded.types.some((t) => SchemaAST.isUndefined(t) || SchemaAST.isNull(t))
    ? "optionalJson"
    : "json";
};

/** A content type's `type/subtype`, lowercased, as the `mime` crate reads it. */
const essence = (contentType: string): string =>
  (contentType.split(";")[0] ?? "").trim().toLowerCase();

/** axum's `json_content_type`: `application/json`, or `application/<anything>+json`. */
export const isJsonContentType = (contentType: string | undefined): boolean => {
  if (contentType === undefined) return false;
  const m = /^([^/\s]+)\/([^/\s]+)$/.exec(essence(contentType));
  if (m === null || m[1] !== "application") return false;
  return m[2] === "json" || (m[2] as string).endsWith("+json");
};

export const JSON_CONTENT_TYPE = "Expected request with `Content-Type: application/json`";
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
      if (essence(contentType ?? "") !== "application/x-www-form-urlencoded") {
        return HttpServerResponse.text(FORM_CONTENT_TYPE, { status: 415 });
      }
      return yield* next;
    }
    if (contentType === undefined && rule === "optionalJson") {
      // axum reads `None` and ignores the body: the decoder reads the `null` it writes `None` as.
      const none = HttpServerRequest.fromWeb(
        new Request(`http://mergeloop${request.url}`, {
          method: request.method,
          headers: { ...request.headers, "content-type": "application/json" },
          body: "null",
        }),
      );
      return yield* Effect.provideService(next, HttpServerRequest.HttpServerRequest, none);
    }
    if (!isJsonContentType(contentType)) {
      return HttpServerResponse.text(JSON_CONTENT_TYPE, { status: 415 });
    }
    const text = yield* Effect.orDie(request.text);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      return HttpServerResponse.text(
        `Failed to parse the request body as JSON: ${(e as Error).message}`,
        { status: 400 },
      );
    }
    // `Option<Json<T>>` given a body reads a `T` from it: `null` is no struct.
    if (parsed === null && rule === "optionalJson") {
      return toResponse(
        new Unprocessable({
          message:
            "Failed to deserialize the JSON body into the target type: Expected an object, got null",
        }),
      );
    }
    // Effect's decoder picks a body's codec by its exact type: a `+json` axum takes is JSON.
    // The body is read: the decoder gets it again from a request that holds it.
    const json = HttpServerRequest.fromWeb(
      new Request(`http://mergeloop${request.url}`, {
        method: request.method,
        headers: { ...request.headers, "content-type": "application/json" },
        body: text,
      }),
    );
    return yield* Effect.provideService(next, HttpServerRequest.HttpServerRequest, json);
  });

/**
 * A route's body extractor, before its handler: on every route that reads a body, inside
 * `CallerMiddleware`, as axum runs `Json` and `Form` after `Caller`, so a request with no caller
 * is refused for that first.
 */
export class Body extends HttpApiMiddleware.Service<Body>()("@mergeloop/api/Body") {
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
