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
/** How long one request holds a session it checks. A check that dies lets go after it. */
export const CHECK_HOLD = MINUTE;
/**
 * How long a check may take, all of it: the refresh, the reads after it, and its writes. Half the
 * hold, so its holder gives up long before another request may claim the check and spend the
 * same single-use refresh token; the other half covers the save a refresh must finish, and
 * clocks that differ between isolates. Each call to GitHub within it ends at 30 seconds.
 */
export const CHECK_DEADLINE = CHECK_HOLD / 2;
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
