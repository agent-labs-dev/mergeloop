// MergeLoop's changelog: `crates/web/src/changelog.rs`. Each entry is
// `content/changelog/<YYYY-MM-DD>-<slug>.md`; `changelog.json` is them all, parsed and ordered,
// written by `scripts/changelog.ts` and checked against the folder by `changelog.test.ts`.
// No imports, so the script runs this file as it is.

export type Kind = "new" | "improved" | "fixed";

export interface Entry {
  readonly slug: string;
  readonly title: string;
  /** `YYYY-MM-DD`, from the file name. */
  readonly date: string;
  readonly kind: Kind;
  readonly pr: number | null;
  /** A path under `ui/public`, such as `/changelog/you-tab/needs-you.png`. */
  readonly image: string | null;
  readonly body: string;
}

/** What the Worker carries of an entry: what `/api/changelog` answers and orders by. */
export type Bundled = Pick<Entry, "slug" | "title" | "date" | "kind">;

/** How many entries `/api/changelog` answers. */
export const LATEST = 20;

const KINDS: ReadonlyArray<Kind> = ["new", "improved", "fixed"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SLUG = /^[a-z0-9-]+$/;
const U32 = /^\+?\d+$/;

/**
 * Reads a `<YYYY-MM-DD>-<slug>` file name, then a `---`-fenced header of `key: value` lines
 * (title, kind, optional pr and image), then the Markdown body. A reason when it cannot.
 */
export const parse = (stem: string, source: string): Entry | string => {
  const date = stem.slice(0, 10);
  if (stem.length < 11 || stem[10] !== "-" || !ISO_DATE.test(date)) {
    return `file name ${JSON.stringify(stem)} must be YYYY-MM-DD-<slug>`;
  }
  const slug = stem.slice(11);
  if (!SLUG.test(slug)) {
    return `slug ${JSON.stringify(slug)} must be lowercase letters, digits and hyphens`;
  }
  if (!source.startsWith("---\n")) return "must start with a --- header";
  const rest = source.slice(4);
  const close = rest.indexOf("\n---\n");
  if (close < 0) return "the --- header is not closed";
  let title: string | undefined;
  let kind: Kind | undefined;
  let pr: number | null = null;
  let image: string | null = null;
  for (const line of rest.slice(0, close).split("\n")) {
    if (line.trim() === "") continue;
    const colon = line.indexOf(":");
    if (colon < 0) return `header line ${JSON.stringify(line)} is not \`key: value\``;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (value === "") return `header key ${JSON.stringify(key)} is empty`;
    switch (key) {
      case "title":
        title = value;
        break;
      case "kind":
        if (!(KINDS as ReadonlyArray<string>).includes(value)) {
          return `kind ${JSON.stringify(value)} is not new, improved or fixed`;
        }
        kind = value as Kind;
        break;
      case "pr": {
        const n = U32.test(value) ? Number(value) : Number.NaN;
        if (!(n <= 0xffff_ffff)) return `pr ${JSON.stringify(value)} is not a number`;
        pr = n;
        break;
      }
      case "image":
        if (!value.startsWith("/changelog/")) {
          return `image ${JSON.stringify(value)} must be under /changelog/`;
        }
        image = value;
        break;
      default:
        return `unknown header key ${JSON.stringify(key)}`;
    }
  }
  if (title === undefined) return "missing title";
  if (kind === undefined) return "missing kind";
  return { slug, title, date, kind, pr, image, body: rest.slice(close + 5) };
};

const byBytes = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Newest day first, then new before improved before fixed, then by slug. */
export const order = <E extends Bundled>(entries: ReadonlyArray<E>): Array<E> =>
  [...entries].sort(
    (a, b) =>
      byBytes(b.date, a.date) ||
      KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
      byBytes(a.slug, b.slug),
  );

/** The entries' file names, without `.md`. The folder's README is not one. */
export const stems = (files: ReadonlyArray<string>): Array<string> =>
  files.flatMap((f) => (f.endsWith(".md") && f !== "README.md" ? [f.slice(0, -3)] : []));

/** The bundle of a folder's entries, each `[stem, source]`: what `changelog.json` holds. */
export const bundle = (
  files: ReadonlyArray<readonly [string, string]>,
): Array<Bundled> | { readonly stem: string; readonly why: string } => {
  const out: Array<Bundled> = [];
  for (const [stem, source] of files) {
    const e = parse(stem, source);
    if (typeof e === "string") return { stem, why: e };
    out.push({ slug: e.slug, title: e.title, date: e.date, kind: e.kind });
  }
  return order(out);
};
