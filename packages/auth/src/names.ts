// A repository's name, as a key: the one boundary every lookup, key and comparison of a
// repository's name in this package goes through.
//
// GitHub's alphabet. An account (a user or an organisation): "Username may only contain
// alphanumeric characters or single hyphens, and cannot begin or end with a hyphen" (GitHub's
// sign-up form), and an Enterprise Managed User's adds `_` and its enterprise's shortcode
// (docs.github.com, "Usernames for managed user accounts"). A repository: "can only contain ASCII
// letters, digits, and the characters ., -, and _" (GitHub's new-repository form), and is never
// `.` or `..`. Both are ASCII, and GitHub compares them ignoring ASCII case.
//
// So a name outside that alphabet is none GitHub can have: it has no key, and is refused as the
// unknown repository it is, before any cache or call. Inside it, case folds by ASCII alone:
// `toLowerCase` would fold U+212A (the Kelvin sign) to `k`, and `acme/Kernel` would find what
// GitHub said of `acme/kernel`.
import { Str } from "@mergeloop/core";
import * as Option from "effect/Option";

/** An account's characters. Lengths are left to GitHub: they decide no collision. */
const OWNER = /^[A-Za-z0-9_-]+$/;
/** A repository's characters. */
const NAME = /^[A-Za-z0-9._-]+$/;

/** Whether `owner` is a name GitHub can give an account: the App's owner in setup too. */
export const validOwner = (owner: string): boolean => OWNER.test(owner);

/** `owner/name` folded by ASCII case, or `None` for a name GitHub cannot have. */
export const repoKey = (repo: {
  readonly owner: string;
  readonly name: string;
}): Option.Option<string> =>
  validOwner(repo.owner) && NAME.test(repo.name) && repo.name !== "." && repo.name !== ".."
    ? Option.some(Str.asciiLowercase(`${repo.owner}/${repo.name}`))
    : Option.none();

/** The key of a full name as GitHub writes one, `owner/name`: `None` for any other. */
export const fullNameKey = (fullName: string): Option.Option<string> => {
  const slash = fullName.indexOf("/");
  return slash < 0
    ? Option.none()
    : repoKey({ owner: fullName.slice(0, slash), name: fullName.slice(slash + 1) });
};
