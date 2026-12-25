// Guards on paging, so no answer GitHub could give runs a loop forever: a cap on pages, which is
// a failure that names it when reached, never a short result; and for cursors, one that repeats
// or is empty, or an empty page that says there is a next, is a failure too.
import { GitHubFailed } from "../errors.ts";
import { type Json, str } from "../wire/json.ts";

/** The most pages a REST list is read to: 5000 items, past any commit's checks or runs. */
export const MAX_REST_PAGES = 50;

/** A cursor-paged GraphQL connection's next cursor, or `undefined` at its end. */
export class Cursors {
  private readonly seen = new Set<string>();
  private pages = 0;

  constructor(
    private readonly what: string,
    private readonly maxPages: number,
  ) {}

  /** The cursor after a page of `count` nodes with `pageInfo`, or why paging must stop. */
  next(pageInfo: Json, count: number): string | undefined | GitHubFailed {
    this.pages++;
    const more = (pageInfo as { hasNextPage?: unknown } | null)?.hasNextPage === true;
    if (!more) return undefined;
    const cursor = str((pageInfo as { endCursor?: unknown } | null)?.endCursor);
    const fail = (why: string) => new GitHubFailed({ reason: `${this.what}: ${why}` });
    if (cursor === undefined || cursor === "") return fail("a next page without a cursor");
    if (count === 0) return fail("an empty page that says there is a next");
    if (this.seen.has(cursor)) return fail(`the cursor ${JSON.stringify(cursor)} came again`);
    if (this.pages >= this.maxPages) return fail(`more than ${this.maxPages} pages`);
    this.seen.add(cursor);
    return cursor;
  }
}
