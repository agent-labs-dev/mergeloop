/**
 * Text as Postgres can keep it: `text` and `jsonb` refuse U+0000, so each becomes U+FFFD, as a
 * byte that is not UTF-8 does.
 */
export const keepable = (text: string): string =>
  text.includes("\0") ? text.replaceAll("\0", "\uFFFD") : text;
