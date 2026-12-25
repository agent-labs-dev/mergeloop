// A branch's name as git takes one: the one rule the runner's request and the Publisher's spec
// both check a branch by.

/**
 * A branch's name, as `git check-ref-format --branch` takes it, held to printable ASCII and 255
 * bytes: no `:` (a lease could not be split), no component led by `.` or ended by `.lock`, no
 * `..`, `@{`, `//`, a lone `@` or `HEAD`, and no leading `-` or trailing `/` or `.`.
 */
export const isBranch = (u: unknown): u is string => {
  if (typeof u !== "string" || u.length === 0 || u.length > 255) return false;
  if (!/^[\x21-\x7e]+$/.test(u) || /[:?*[\\^~]/.test(u)) return false;
  if (
    u === "@" ||
    u === "HEAD" ||
    u.startsWith("-") ||
    u.includes("..") ||
    u.includes("@{") ||
    u.includes("//")
  )
    return false;
  if (u.endsWith("/") || u.endsWith(".")) return false;
  return u.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
};
