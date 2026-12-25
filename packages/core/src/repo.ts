import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Schema from "effect/Schema";
import { compareCodePoints } from "./str.ts";

/**
 * A repository on GitHub, as `owner/name`. Ported from `RepoName` in `crates/core/src/lib.rs`.
 * Decoding accepts any two strings, as serde does; `parse` is what validates.
 */
export class RepoName extends Schema.Class<RepoName>("RepoName")({
  owner: Schema.String,
  name: Schema.String,
}) {
  /** Parses `owner/name`. */
  static parse(s: string): Option.Option<RepoName> {
    const i = s.indexOf("/");
    if (i < 0) return Option.none();
    const owner = s.slice(0, i);
    const name = s.slice(i + 1);
    if (owner === "" || name === "" || name.includes("/")) return Option.none();
    return Option.some(new RepoName({ owner, name }));
  }

  /** Rust's derived `Ord`: by owner, then name, each in code point order. */
  static readonly Order: Order.Order<RepoName> = Order.Struct({
    owner: Order.make(compareCodePoints),
    name: Order.make(compareCodePoints),
  });

  override toString(): string {
    return `${this.owner}/${this.name}`;
  }
}

/** A repo under one GitHub App installation: the unit one queue actor owns. */
export class RepoKey extends Schema.Class<RepoKey>("RepoKey")({
  installationId: Schema.Int.check(Schema.isGreaterThan(0)),
  repo: RepoName,
}) {
  /** `<installation_id>/<owner>/<name>`, the name the queue actor is addressed by. */
  override toString(): string {
    return `${this.installationId}/${this.repo.owner}/${this.repo.name}`;
  }
}
