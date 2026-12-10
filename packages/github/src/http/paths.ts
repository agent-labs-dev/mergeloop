// A git ref's name as part of a URL's path.

/**
 * `ref` for a path: each of its segments percent-encoded, its slashes kept, as GitHub's routes
 * that end in a ref read them. A branch may be named `topic#42` or `a?b`: sent as it is, what
 * follows the `#` or `?` never reaches GitHub, and the request is for another ref.
 */
export const refPath = (ref: string): string => ref.split("/").map(encodeURIComponent).join("/");
