// The names and lifetimes of `crates/web/src/auth.rs` and `oauth.rs`. Times are milliseconds, as
// the stores keep them; a cookie's `Max-Age` is seconds, as the header says it.
//
// The cookie names are the ones browsers hold today: the legacy `mp_` names stay, so a sign-in
// in progress, a session, or a consent secret survives the cutover unnoticed.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The session: the browser's cookie, or an MCP client's bearer token. Legacy name kept. */
export const SESSION_COOKIE = "mp_session";
/** A sign-in in progress, in the browser that started it: `<state>.<PKCE verifier>`. Legacy. */
export const OAUTH_COOKIE = "mp_oauth";
/** The App's creation in progress: its `state`. Legacy name kept. */
export const MANIFEST_COOKIE = "mp_manifest";
/** A sign-in for an MCP client, in the browser that started it: base64url JSON. Legacy. */
export const MCP_COOKIE = "mp_mcp";
/** The newly installed workspace to open after the browser signs in again. Legacy. */
export const INSTALL_COOKIE = "mp_install";
/** The browser that signed in: the secret that binds a consent request to it. Legacy. */
export const CONSENT_COOKIE = "mp_consent";

/** From the session's last check: an active session does not end. */
export const USER_SESSION = 30 * DAY;
/** The session cookie outlives any session: the server's expiry is the one that counts. */
export const SESSION_COOKIE_AGE = 400 * DAY;
/** How often a session reads the user's installations from GitHub again. */
export const RECHECK = HOUR;
/**
 * While GitHub does not answer, a session keeps the installations it read for this long: as long
 * as a session lasted before sessions were checked.
 */
export const MAX_STALE = 8 * HOUR;
/** The steps of a check before its refresh: the claim, the read after it, opening the token. */
export const PREP_BOUND = 5 * SECOND;
/** A refresh's call to GitHub: the user-call timeout of `packages/github`, the Rust's 30 s. */
export const REFRESH_BOUND = 30 * SECOND;
/** The one write a refresh's outcome needs: its token saved, or, refused, its session deleted. */
export const SAVE_BOUND = 5 * SECOND;
/**
 * What the hold protects, counted from the claim: the single-use refresh token, spent by the
 * refresh and kept by its save. Their sum: by then the refresh has been answered and its token
 * saved, or the check has given up on both. The reads and writes after the save spend nothing,
 * and may outlive the hold.
 */
export const CHECK_DEADLINE = PREP_BOUND + REFRESH_BOUND + SAVE_BOUND;
/**
 * How long a claim holds the session from other requests: four budgets, 160 s, so a holder's
 * refresh and save are done long before another may claim, with three budgets (120 s) left for
 * clocks that differ between isolates.
 */
export const CHECK_HOLD = 4 * CHECK_DEADLINE;
/** How long an MCP client has to trade its one-time code. */
export const LOGIN_CODE = 2 * MINUTE;
export const SETUP_SESSION = HOUR;
/** GitHub gives the manifest flow one hour. */
export const MANIFEST_FLOW = HOUR;
export const LOGIN_FLOW = 10 * MINUTE;
/** How long the user has to answer the consent page. */
export const CONSENT = 5 * MINUTE;
/** The longest client name the consent page shows. */
export const NAME_MAX = 100;
/**
 * How long what GitHub said of a token holds. A token revoked meanwhile still reads the queue
 * until then, but changes nothing: the labels go on with the token itself.
 */
export const SEEN_FOR = 5 * MINUTE;

/**
 * How long "the App is not installed on this repo" is kept: a minute, so a caller polling one
 * repo without the App asks the App once a minute, and a repo the App was installed on a moment
 * ago reads as not installed for at most that long.
 */
export const NOT_INSTALLED_FOR = MINUTE;
