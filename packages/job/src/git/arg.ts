// What may reach git as an argument. `run.ts` takes only an `Arg`, and the functions here are
// the only ones that make one: `fixed` for what the code itself writes, a string literal; the
// guards for anything else, from the spec or the repository. So a value from elsewhere cannot
// reach git without a guard: the typecheck refuses it.
import { GitFailed } from "./run.ts";

declare const brand: unique symbol;
/** An argument git may be given: a literal of the code's own, or a value a guard let through. */
export type Arg = string & { readonly [brand]: true };

/** `S`, when it is a string literal: never for `string` or a template with a `string` in it. */
type Literal<S extends string> = string extends S
  ? never
  : // A template with a `string` in it is an index key, which `{}` satisfies; a literal is not.
    // biome-ignore lint/complexity/noBannedTypes: `{}` is the probe this needs.
    {} extends Record<S, 1>
    ? never
    : S;

/** Arguments the code writes itself: each must be a string literal. */
export const fixed = <const T extends ReadonlyArray<string>>(
  ...args: { readonly [K in keyof T]: Literal<T[K]> }
): ReadonlyArray<Arg> => args as unknown as ReadonlyArray<Arg>;

const refuse = (why: string, value: string): never => {
  throw new GitFailed(
    "git",
    "argument",
    null,
    "",
    `git: refused ${why}: ${JSON.stringify(value.slice(0, 80))}`,
  );
};

const NUL = (value: string) => value.includes("\0") && refuse("an argument with a NUL", value);

/**
 * A revision, path or URL from the spec or the repository, as git's operand: refused when git
 * would read it as an option (a leading `-`), as an exclusion or a negative refspec (a leading
 * `^`), or when it holds a NUL.
 */
export const operand = (value: string): Arg => {
  NUL(value);
  if (value.startsWith("-")) refuse("an argument it would read as an option", value);
  if (value.startsWith("^")) refuse("an argument it would read as an exclusion", value);
  return value as Arg;
};

/** What a fetch refspec names: a full ref, with none of what git reads as a pattern or a range. */
const REF = /^refs\/[^\0- :*?[\\^~\x7f]+$/;
const isRef = (ref: string) =>
  REF.test(ref) && !ref.includes("..") && !ref.includes("@{") && !ref.endsWith("/");

declare const refspecBrand: unique symbol;
/** A fetch's refspec: only `refspec` makes one, so nothing else reaches a fetch as one. */
export type Refspec = Arg & { readonly [refspecBrand]: true };

/**
 * A fetch's refspec, `+src:dst`, each side a full ref: nothing git reads as an option, a negative
 * refspec, a pattern, a range, or a second refspec.
 */
export const refspec = (src: string, dst: string): Refspec => {
  for (const side of [src, dst]) if (!isRef(side)) refuse("a refspec of that ref", side);
  return `+${src}:${dst}` as Refspec;
};

/**
 * A path after `--`, where git reads nothing as an option: refused only when it holds a NUL. Its
 * call runs with literal pathspecs, so no character in it is magic.
 */
export const path = (value: string): Arg => {
  NUL(value);
  return value as Arg;
};

/** `^rev`: the commits a bundle leaves out. */
export const exclusion = (rev: Arg): Arg => `^${rev}` as Arg;

/** `a..b`: the commits on `b` and not on `a`. */
export const range = (a: Arg, b: Arg): Arg => `${a}..${b}` as Arg;

/**
 * An option written in the code and the value that follows it from elsewhere: git reads the value
 * only as the option's, whatever it starts with.
 */
export const option = <const F extends string>(
  flag: Literal<F>,
  value: string,
): readonly [Arg, Arg] => {
  NUL(value);
  return [flag as unknown as Arg, value as Arg];
};
