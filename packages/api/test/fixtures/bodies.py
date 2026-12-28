# Writes bodies.jsonl: a body of each route, in the JSON the Rust writes (keys in declaration
# order, no spaces), and where its values come from. `evidence` is the Rust test whose assertions
# the body holds, or "types" when no Rust test shows that route's body and the body rests on its
# `Serialize` types alone. Then `serde/` sends each through the Rust's own types:
#   python3 bodies.py && (cd serde && CARGO_TARGET_DIR=/tmp/routes-author/target \
#     cargo run --offline -q < ../bodies.jsonl > ../bodies.rust.jsonl)
import json

def j(v):
    return json.dumps(v, separators=(",", ":"), ensure_ascii=False)

F = []
def add(route, part, ty, value, evidence="types"):
    F.append({"route": route, "part": part, "type": ty, "evidence": evidence, "json": j(value)})

person = {"login": "ana", "avatar_url": "https://avatars.githubusercontent.com/u/1"}
hold = {"reason": "changes_requested", "layer": 4, "message": "A required reviewer asked for changes."}
status_on = {"state": "on", "installed": True, "has_config": True, "override": None,
             "config_error": None, "hold": None, "missing_key": None}
status_held = {"state": "paused", "installed": True, "has_config": False, "override": "off",
               "config_error": "line 3: unknown field `lable`", "hold": {"reason": "no_subscription", "layer": None, "message": "This repo is private, and the workspace has no subscription."},
               "missing_key": {"tasks": [{"task": "fix", "provider": "openai"}], "message": "No OpenAI key.", "settings_url": "https://mergeloop.ai/w/1/settings"}}
queue = {"trunk": "main", "state": "held", "stage": "checks", "hold": hold, "priority": True,
         "position": 2, "stack": {"id": 900, "layers": [7, 8]}, "batch_pr": None}
state = {"repo": "o/r", "number": 7, "url": "https://mergeloop.ai/o/r/pull/7", "mergeloop": status_on,
         "queue": queue, "merged": None, "ejected": None}
never_queued = {"repo": "o/r", "number": 5, "url": "https://mergeloop.ai/o/r/pull/5", "mergeloop": status_held,
                "queue": None, "merged": {"at": "2026-12-08T11:00:00Z", "sha": "abc123"}, "ejected": {"at": "2026-12-07T10:00:00Z", "reason": "checks failed"}}
pull = {"title": "top", "url": "https://github.com/o/r/pull/8", "author": person, "created_at": "2026-12-08T10:00:00Z",
        "head_ref": "feat/top", "fork": False, "additions": 3, "deletions": 1, "changed_files": 2,
        "review_decision": "review_required", "reviews": [{"reviewer": person, "approved": True}],
        "requested": [person], "checks": "pending"}
layer = lambda n, title, checks: {"number": n, "title": title, "url": f"https://github.com/o/r/pull/{n}", "head_ref": f"l{n}",
                                  "author": None, "additions": 3, "deletions": 0, "checks": checks}
brief = {"status": "asks", "asks": 1, "sent_back": 0, "cleared": 2, "asked": ["mona"], "answered_by": None, "failed": False}
entry = {"number": 8, "stack_id": 900, "priority": False, "state": "held", "stage": "review", "step": None,
         "fixes": 1, "fix_budget": 3, "detail": "Waiting for a human.", "hold": hold, **pull,
         "layers": [7, 8], "stack": [layer(7, "bottom", "passed"), layer(8, "top", "pending")], "review": brief}
single = {"number": 1, "stack_id": None, "priority": True, "state": "active", "stage": None, "step": "rebasing",
          "fixes": 0, "fix_budget": 3, "detail": None, "hold": None, **{**pull, "title": "", "author": None, "review_decision": None, "reviews": [], "requested": [], "checks": None},
          "layers": [], "stack": [], "review": None}
spend = {"task": "review", "done": True, "files": "a.rs, b.rs", "turns": 12, "cost_usd": 0.4235, "model": "claude-sonnet-4-5", "effort": "high"}
event = {"repo": "o/r", "pr": 7, "at": "2026-12-08T11:59:00Z", "kind": "rerun-passed", "message": "`test` passed on its rerun.", "spend": spend}
bare_event = {"repo": "o/r", "pr": 7, "at": "2026-12-08T11:58:00Z", "kind": "queued", "message": "Queued by ana.", "spend": None}
model = lambda i, n: {"id": i, "name": n}
providers = [{"id": "anthropic", "name": "Anthropic", "models": [model("claude-sonnet-4-5", "Claude Sonnet 4.5")]},
             {"id": "openai", "name": "OpenAI", "models": [model("gpt-5", "GPT-5")]}]
bars = [{"kind": "security", "bar": 70}, {"kind": "public_api", "bar": "always_ask"}]
repo_review = {"enabled": None, "bars": bars, "require_resolved": True, "depth": "deep"}
settings = {"label": "mergeloop", "batch_size": 4, "provider": "anthropic", "model": "claude-sonnet-4-5", "effort": "high",
            "overrides": {"rebase": None, "fix": {"provider": "openai", "model": "gpt-5"}, "review": None},
            "verify": ["cargo test"], "fix_ci": True, "fix_ci_attempts": 2, "branches": ["main", "release"],
            "up_to_date_paths": ["alembic/versions/**"],
            "review": repo_review}
defaults_settings = {**settings, "review": {"enabled": True, "bars": []}}
pr_ref = {"number": 41, "url": "https://github.com/o/r/pull/41"}
update_pull = {"file": "settings", "pull_request": pr_ref, "queued": False, "note": "The repo's queue is off."}
ws_defaults = {"label": "mergeloop", "batch_size": 1, "provider": "openai", "model": "gpt-5", "effort": "medium",
               "overrides": {"rebase": None, "fix": None, "review": {"provider": "anthropic", "model": "claude-sonnet-4-5"}},
               "fix_ci": False, "fix_ci_attempts": 0}
secret = {"hint": "…f00d", "updated_at": "2026-12-01T09:00:00Z"}
settings_view = {"api_keys": [{"provider": providers[0], "key": secret}, {"provider": providers[1], "key": None}],
                 "chatgpt": {"login": None, "sign_in": {"user_code": "ABCD-1234", "verification_url": "https://auth.openai.com/codex/device", "interval_secs": 5}}}
code = [{"number": 9, "kind": "context", "text": "x", "hot": True}, {"number": None, "kind": "removed", "text": "y", "hot": False}]
finding = {"id": "f2", "kind": "security", "title": "Token in the log", "file": "a.rs", "line": 3, "confidence": 52,
           "lean": "pre_existing", "finding": "The token is logged.", "unsure": "", "checked": ["the callers"],
           "would_clear": "A redaction.", "suggestion": "Redact it.",
           "evidence": {"command": "cargo test leak", "files": ["tests/leak.rs"], "patch": "diff --git a/tests/leak.rs", "output": "test leak ... FAILED", "failed": True},
           "verified": {"needed": 2, "upheld": True, "votes": [{"verdict": "holds", "why": "It is logged."}, {"verdict": "abstained", "why": ""}]},
           "code": code, "related": [{"file": "c.rs", "line": None, "why": "The caller.", "code": []}],
           "also_at": [{"file": "b.rs", "line": 9, "code": code[:1]}], "asked": True, "sent_back": False, "withdrawn": False,
           "issue": "https://github.com/o/r/issues/new?title=x", "needs_human": True, "threaded": False, "bar": 90, "outcome": None}
review = {"status": "asks", "head_sha": "abc123", "error": None, "refused": False, "ran_out": None, "summary": "One question.",
          "findings": [finding, {**finding, "id": "f3", "kind": "other", "lean": "change", "evidence": None, "verified": None, "code": [], "related": [], "also_at": [], "bar": "always_ask", "outcome": "fixed", "issue": None}],
          "asked": ["mona"], "answers": [{"finding": "f3", "call": "fine", "note": ""}], "answered_by": None, "note": "",
          "questions": [{"id": "q1", "finding": "f2", "question": "Is it meant?", "by": "mona", "answer": None, "error": None}],
          "created_at": "2026-12-08T11:00:00Z", "updated_at": "2026-12-08T11:05:00Z"}
failed_review = {**review, "status": "failed", "error": "The agent ran out of turns.", "ran_out": "turns", "findings": [], "asked": [], "answers": [], "questions": []}
build = {"id": 3, "repo": "o/r", "issue": 1, "title": "Add a flag", "status": "claimed", "holder": "ana", "claim": 11,
         "stage": "reviewing", "heard_secs": 0, "pr": None, "reason": None}
ready = {**build, "id": 4, "issue": 2, "status": "ready", "holder": None, "claim": 0, "stage": None, "heard_secs": None}
landing = {**build, "status": "landing", "pr": 40}
stuck = {**build, "status": "stuck", "pr": 40, "reason": "The tests need a database."}
claimed = {"build": 3, "claim": 11, "repo": "o/r", "clone_url": "https://github.com/o/r.git", "issue": 1, "title": "Add a flag",
           "body": "Add `--flag`.", "default_branch": "main", "branch": "mergeloop/build-3", "verify": ["cargo test"],
           "author": {"name": "mergeloop[bot]", "email": "1+mergeloop[bot]@users.noreply.github.com"},
           "co_author": {"name": "ana", "email": "1+ana@users.noreply.github.com"}, "pr": None}
pricing = {"price_usd": 15, "trial_days": 14, "fair_use_prs": 200, "fair_use_jobs": 2000}
billing = {"access": "new", "trial_days_left": None, "seats": [], "pricing": pricing, "manageable": False}
trial = {**billing, "access": "trial", "trial_days_left": 9, "seats": ["ana", "ben"], "manageable": True}
W = "/api/w/:id"
R = f"{W}/repos/:owner/:name"
P = f"{R}/pulls/:number"
B = f"{W}/builds/:build"

add("GET /api/changelog", "success", "Vec<ChangelogEntryView>", [{"slug": "mcp", "title": "Agents call every route", "kind": "new"}, {"slug": "review-depth", "title": "Deep reviews", "kind": "improved"}, {"slug": "retry", "title": "Retry a review", "kind": "fixed"}])
add("GET /api/session", "success", "SessionView", {"status": "signed_in", "setup_unlocked": False, "user": {"login": "ada", "avatar_url": ""}, "app": {"slug": "mp", "html_url": "https://github.com/apps/mp", "install_url": "https://github.com/apps/mp/installations/new"}, "workspaces": [{"installation_id": 1, "account": "o", "account_type": "Organization", "avatar_url": ""}], "analytics": None, "pricing": pricing}, "lib.rs an_mcp_tool_calls_its_route: user.login ada")
add("GET /api/session", "success", "SessionView", {"status": "needs_setup", "setup_unlocked": True, "user": None, "app": None, "workspaces": [], "analytics": {"key": "phc_x", "host": "https://eu.i.posthog.com"}, "pricing": None})
add("POST /api/setup/unlock", "payload", "Unlock", {"token": "0123456789abcdef0123456789abcdef"})
add("POST /api/setup/manifest", "payload", "ManifestRequest", {"owner": "o", "organization": True})
add("POST /api/setup/manifest", "success", "ManifestForm", {"action": "https://github.com/organizations/o/settings/apps/new?state=s", "manifest": "{\"name\":\"MergeLoop\"}"})
add("GET /.well-known/oauth-protected-resource", "success", "Value", {"authorization_servers": ["http://localhost:8080"], "bearer_methods_supported": ["header"], "resource": "http://localhost:8080/mcp"})
add("GET /.well-known/oauth-protected-resource/mcp", "success", "Value", {"authorization_servers": ["http://localhost:8080"], "bearer_methods_supported": ["header"], "resource": "http://localhost:8080/mcp"})
add("GET /.well-known/oauth-authorization-server", "success", "Value", {"authorization_endpoint": "http://localhost:8080/oauth/authorize", "code_challenge_methods_supported": ["S256"], "grant_types_supported": ["authorization_code"], "issuer": "http://localhost:8080", "registration_endpoint": "http://localhost:8080/oauth/register", "response_types_supported": ["code"], "token_endpoint": "http://localhost:8080/oauth/token", "token_endpoint_auth_methods_supported": ["none"]})
add("POST /oauth/register", "payload", "Registration", {"redirect_uris": ["http://127.0.0.1:33418/callback"], "client_name": "Claude Code"})
add("POST /oauth/register", "success", "Value", {"client_id": "mcp_abc", "client_name": "Claude Code", "grant_types": ["authorization_code"], "redirect_uris": ["http://127.0.0.1:33418/callback"], "response_types": ["code"], "token_endpoint_auth_method": "none"})
add("POST /oauth/register", "success", "Value", {"client_id": "mcp_abc", "client_name": None, "grant_types": ["authorization_code"], "redirect_uris": ["https://claude.ai/api/mcp/auth_callback"], "response_types": ["code"], "token_endpoint_auth_method": "none"})
add("POST /oauth/register", "error", "Value", {"error": "invalid_redirect_uri", "error_description": "MergeLoop redirects only to a loopback address."}, "lib.rs an_mcp_client_finds_how_to_sign_in: error invalid_redirect_uri")
add("POST /oauth/token", "success", "Value", {"access_token": "tok", "token_type": "Bearer"}, "lib.rs an_mcp_client_trades_its_code_for_a_session: access_token tok, token_type Bearer")
add("POST /oauth/token", "error", "Value", {"error": "invalid_grant", "error_description": "This sign-in expired, or was used."}, "lib.rs an_mcp_client_trades_its_code_for_a_session: error invalid_grant")
add("GET /api/v1/repos/:owner/:name/pulls/:number", "success", "PullStateView", state)
add("GET /api/v1/repos/:owner/:name/pulls/:number", "success", "PullStateView", never_queued, "v1.rs tests: hold reason changes_requested, layer 4")
add("GET /api/v1/repos/:owner/:name/pulls", "success", "PullsView", {"pulls": [state, never_queued]})
add(f"GET {W}/lanes", "success", "Vec<LaneView>", [{"repo": "o/r", "trunk": "main", "entries": [entry, single], "batch": None}, {"repo": "o/s", "trunk": "release", "entries": [], "batch": 12}], "api.rs tests: stack[0].number 7, stack[0].additions 3, stack[1].title top, stack[1].checks pending; number 1, title \"\", no `pull` key")
add(f"GET {W}/pulls", "success", "Vec<OpenPullView>", [{"repo": "o/r", "number": 8, "draft": True, "base_ref": "main", "labels": ["mergeloop", "bug"], **pull, "dashboard_url": "https://mergeloop.ai/o/r/pull/8", "queue": queue, "ejected": None}, {"repo": "o/r", "number": 9, "draft": False, "base_ref": "main", "labels": [], **{**pull, "author": None, "checks": None, "review_decision": "approved"}, "dashboard_url": "https://mergeloop.ai/o/r/pull/9", "queue": None, "ejected": {"at": "2026-12-08T09:00:00Z", "reason": "A conflict the agent could not resolve."}}])
add(f"GET {W}/events", "success", "Vec<EventView>", [event, bare_event])
add(f"GET {W}/history", "success", "ExitsPage", {"exits": [{"id": 77, "repo": "o/r", "trunk": "main", "number": 7, "outcome": "merged", "detail": "", "title": "top", "url": "https://github.com/o/r/pull/7", "author": person, "fork": False, "enqueued_at": "2026-12-08T10:00:00Z", "steps": [{"step": "waiting", "secs": 12.5}, {"step": "checks", "secs": 310.25}], "at": "2026-12-08T10:30:00Z"}, {"id": 76, "repo": "o/r", "trunk": "main", "number": 6, "outcome": "removed", "detail": "Dequeued by ana.", "title": "x", "url": "https://github.com/o/r/pull/6", "author": None, "fork": True, "enqueued_at": None, "steps": [], "at": "2026-12-08T09:30:00Z"}], "next": 76})
add(f"GET {W}/history", "success", "ExitsPage", {"exits": [], "next": None})
runs = lambda n: {"runs": n, "failed": 1, "turns": 40, "cost_usd": 1.25, "unpriced": 0}
add(f"GET {W}/history/stats", "success", "HistoryStatsView", {"current": [{"repo": "o/r", "merged": 12, "ejected": 1, "removed": 0, "p50_secs": 600.5, "p95_secs": 2400.75}], "previous": [{"repo": None, "merged": 0, "ejected": 0, "removed": 0, "p50_secs": None, "p95_secs": None}], "developers": [{"author": person, "bot": False, "merged": 3, "ejected": 0, "removed": 1, "p50_secs": 300.5, "p95_secs": None}], "merged_by_day": [0, 2, 5], "steps": [{"step": "rebasing", "mean_secs": 30.5, "p50_secs": 20.25, "p95_secs": 90.75}], "llms": [{"model": "claude-sonnet-4-5", "effort": None, "rebase": runs(2), "fix": runs(1), "review": runs(9)}]})
add(f"GET {W}/history/review", "success", "ReviewStatsView", {"days": 30, "prs": 12, "changes": {"fixed": 4, "wrong": 1, "intended": 1, "dismissed": 2, "open": 3}, "rounds": {"passed": 10, "first_review": 6, "one_round": 3, "five_plus": 1, "mean_reviews": 1.75, "not_passed": 2}, "humans": {"asked_prs": 3, "answered": 2, "wait_p50_secs": 5400}})
add(f"GET {W}/history/review", "success", "ReviewStatsView", {"days": 7, "prs": 0, "changes": {"fixed": 0, "wrong": 0, "intended": 0, "dismissed": 0, "open": 0}, "rounds": {"passed": 0, "first_review": 0, "one_round": 0, "five_plus": 0, "mean_reviews": None, "not_passed": 0}, "humans": {"asked_prs": 0, "answered": 0, "wait_p50_secs": None}})
add(f"GET {W}/repos", "success", "Vec<RepoView>", [{"repo": "o/r", "private": True, "on": True, "enabled": None, "has_config": True, "config_error": None}, {"repo": "o/s", "private": False, "on": False, "enabled": False, "has_config": False, "config_error": "not YAML"}])
add(f"PUT {R}", "payload", "SetRepo", {"enabled": True})
add(f"PUT {R}", "payload", "SetRepo", {"enabled": None})
add(f"PUT {R}", "payload", "SetRepo", {})
add(f"GET {P}/status", "success", "PullStatusView", {**state, "events": [event, bare_event]})
add(f"GET {P}/next", "success", "NeedView", {"needs": "human", "id": "n-7-3", "repo": "o/r", "number": 7, "layer": 4, "brief": "A human reviews it.", "then": "mergeloop next o/r#7 --after n-7-3", "exit_code": 3, "status": state}, "need.rs tests: needs human, layer 4")
add(f"PUT {P}/queue", "payload", "QueuePull", {"priority": False})
add(f"PUT {P}/queue", "payload", "QueuePull", {})
add(f"PUT {P}/queue", "success", "QueuedView", {"message": "Queued. It goes on hold: this repo is private, and the workspace has no subscription.", "mergeloop": status_held})
add(f"GET {P}/agent-review", "success", "Option<AgentReviewView>", review, "lib.rs: status asks, findings[0].id f2, findings[0].bar 90; review.rs tests: also_at[0] b.rs line 9 code text x, lean pre_existing")
add(f"GET {P}/agent-review", "success", "Option<AgentReviewView>", None)
add(f"POST {P}/agent-review/retry", "success", "Option<AgentReviewView>", failed_review)
add(f"GET {R}/config", "success", "RepoConfigView", {"settings": settings, "defaults": defaults_settings, "follows": False, "efforts": ["low", "medium", "high"], "providers": providers, "path": ".github/mergeloop.yml", "default_branch": "main", "has_file": True, "error": None, "pull_request": pr_ref})
add(f"PUT {R}/config", "payload", "RepoSettingsView", settings)
add(f"PUT {R}/config", "payload", "RepoSettingsView", {k: v for k, v in settings.items() if k not in ("overrides", "review")})
add(f"PUT {R}/config", "success", "UpdatePullView", update_pull)
add(f"GET {R}/skill", "success", "SkillView", {"state": "outdated", "paths": [".agents/skills/mergeloop/SKILL.md", ".claude/skills/mergeloop/SKILL.md"], "legacy": [".claude/skills/mergepatrol/SKILL.md"], "default_branch": "main", "pull_request": None, "pull_request_current": False})
add(f"POST {R}/skill", "success", "UpdatePullView", {**update_pull, "file": "skill", "queued": True, "note": None})
add(f"POST {R}/update", "success", "RepoUpdateView", {"skipped": None, "pulls": [update_pull], "failed": "GitHub refused the skill's branch."})
add(f"POST {R}/update", "success", "RepoUpdateView", {"skipped": "The repo's queue is off.", "pulls": [], "failed": None})
add(f"GET {W}/settings/repo-defaults", "success", "RepoDefaultsView", {"defaults": ws_defaults, "efforts": ["low", "medium", "high"], "providers": providers})
add(f"PUT {W}/settings/repo-defaults", "payload", "WorkspaceDefaultsView", ws_defaults)
add(f"PUT {W}/settings/repo-defaults", "payload", "WorkspaceDefaultsView", {k: v for k, v in ws_defaults.items() if k != "overrides"})
add(f"PUT {W}/settings/repo-defaults", "success", "RepoDefaultsView", {"defaults": {**ws_defaults, "batch_size": 2}, "efforts": ["high"], "providers": providers[:1]})
add(f"GET {W}/settings", "success", "SettingsView", settings_view)
add(f"PUT {W}/settings/api-keys/:provider", "payload", "SetSecret", {"value": "sk-ant-x"})
add(f"PUT {W}/settings/api-keys/:provider", "success", "SettingsView", settings_view)
add(f"DELETE {W}/settings/api-keys/:provider", "success", "SettingsView", {"api_keys": [], "chatgpt": {"login": secret, "sign_in": None}})
add(f"POST {W}/settings/chatgpt", "success", "SettingsView", settings_view)
add(f"DELETE {W}/settings/chatgpt", "success", "SettingsView", {"api_keys": [], "chatgpt": {"login": None, "sign_in": None}})
add(f"POST {W}/settings/chatgpt/poll", "success", "SettingsView", settings_view)
band = lambda f: {"from": f, "findings": 4, "changes": 2, "answered": 1, "overruled": 0}
add(f"GET {W}/settings/review", "success", "ReviewSettingsView", {"enabled": True, "bars": bars, "require_resolved": True, "depth": "standard", "defaults": [{"kind": "security", "bar": 80}], "history": [{"kind": "security", "bands": [band(50), band(90)]}], "days": 90})
add(f"PUT {W}/settings/review", "payload", "SetReviewSettings", {"enabled": False, "bars": bars, "require_resolved": False, "depth": "deep"})
add(f"PUT {W}/settings/review", "payload", "SetReviewSettings", {"enabled": True, "bars": []})
add(f"PUT {W}/settings/review", "success", "ReviewSettingsView", {"enabled": False, "bars": [], "require_resolved": False, "depth": "quick", "defaults": [], "history": [], "days": 90})
add(f"GET {W}/settings/builds", "success", "BuildSettingsView", {"enabled": False})
add(f"PUT {W}/settings/builds", "payload", "BuildSettingsView", {"enabled": True})
add(f"PUT {W}/settings/builds", "success", "BuildSettingsView", {"enabled": True})
add(f"GET {W}/builds", "success", "Vec<BuildView>", [build, ready, landing, stuck], "build_lane.rs: holder ana, stage reviewing, heard_secs 0, status ready; status landing, pr 40")
add(f"POST {W}/builds/claim", "payload", "ClaimBuild", {"daemon": "ana-laptop"})
add(f"POST {W}/builds/claim", "payload", "ClaimBuild", {})
add(f"POST {W}/builds/claim", "success", "Option<ClaimedBuildView>", claimed, "build_lane.rs: issue 1, pr null")
add(f"POST {W}/builds/claim", "success", "Option<ClaimedBuildView>", None)
add(f"POST {B}/heartbeat", "payload", "HeartbeatBuild", {"claim": 11, "daemon": "ana-laptop", "stage": "reviewing"})
add(f"POST {B}/heartbeat", "payload", "HeartbeatBuild", {"claim": 11})
add(f"POST {B}/heartbeat", "success", "BuildView", build)
add(f"GET {B}/task", "success", "ClaimedBuildView", {**claimed, "pr": 40})
add(f"POST {B}/release", "payload", "ReleaseBuild", {"claim": 11, "daemon": None, "stuck": "The tests need a database."})
add(f"POST {B}/release", "success", "BuildView", stuck)
add(f"POST {B}/token", "payload", "MintBuildToken", {"claim": 11, "scope": "read"})
add(f"POST {B}/token", "success", "BuildTokenView", {"token": "ghs_read", "expires_at": "2026-12-08T13:00:00Z"}, "build_lane.rs: token READ_TOKEN")
add(f"POST {B}/pr", "payload", "OpenBuildPr", {"claim": 11, "daemon": "ana-laptop", "title": "Add a flag", "body": "Adds `--flag`."})
add(f"POST {B}/pr", "success", "BuildView", landing, "build_lane.rs: status landing, pr 40")
add(f"POST {B}/report", "payload", "ReportBuild", {"claim": 11, "standing": "merged"})
add(f"POST {B}/report", "success", "BuildView", {**landing, "status": "merged"})
add(f"GET {W}/billing", "success", "Option<BillingView>", billing, "lib.rs billing_shows_only_when_on: access new, pricing.price_usd 15")
add(f"GET {W}/billing", "success", "Option<BillingView>", None, "lib.rs billing_shows_only_when_on: `null` when billing is off")
add(f"POST {W}/billing/checkout", "success", "RedirectView", {"url": "https://checkout.stripe.com/c/pay/cs_x"})
add(f"POST {W}/billing/portal", "success", "RedirectView", {"url": "https://billing.stripe.com/p/session/x"})
add(f"DELETE {W}/billing/seats/:login", "success", "BillingView", trial)

# Bodies the Rust refuses: a request schema refuses them too.
add(f"PUT {W}/settings/review", "payload", "SetReviewSettings", {"enabled": True, "bars": [{"kind": "security", "bar": 49}]})
add(f"PUT {W}/settings/review", "payload", "SetReviewSettings", {"enabled": True, "bars": [{"kind": "security", "bar": "never"}]})
add(f"PUT {W}/settings/review", "payload", "SetReviewSettings", {"bars": []})
add(f"POST {B}/token", "payload", "MintBuildToken", {"claim": 11, "scope": "write"})
add(f"POST {B}/heartbeat", "payload", "HeartbeatBuild", {"daemon": "d"})
add(f"POST {B}/heartbeat", "payload", "HeartbeatBuild", {"claim": -1})
add(f"PUT {P}/queue", "payload", "QueuePull", {"priority": "yes"})
add(f"PUT {R}/config", "payload", "RepoSettingsView", {**settings, "provider": "OpenAI"})
add(f"PUT {R}/config", "payload", "RepoSettingsView", {**settings, "batch_size": 1.5})
add(f"PUT {W}/settings/builds", "payload", "BuildSettingsView", {"enabled": None})
add(f"POST {B}/report", "payload", "ReportBuild", {"claim": 11, "standing": "closed"})
# The one byte the port writes otherwise: serde writes an integral f64 as `1.0`.
F.append({"route": f"GET {W}/events", "part": "success", "type": "Vec<EventView>", "evidence": "types",
          "differs": "An integral f64: serde writes 1.0, JSON.stringify 1.",
          "json": j([{**event, "spend": {**spend, "cost_usd": 1.0}}])})

# Queries and forms, as the browser or the agent sends them: `serde_urlencoded`'s input.
def q(route, ty, text, part="query"):
    F.append({"route": route, "part": part, "type": f"{part}:{ty}", "evidence": "types", "json": text})

q(f"GET {W}/lanes", "LanesQuery", "repo=o%2Fr")
q(f"GET {W}/lanes", "LanesQuery", "")
q(f"GET {W}/pulls", "OpenPullsQuery", "repo=o%2Fr&author=ana")
q(f"GET {W}/events", "EventsQuery", "repo=o%2Fr&pr=7")
q(f"GET {W}/history", "HistoryQuery", "days=30&repo=o%2Fr&author=ana&outcome=merged&before=-76&pr=7")
q(f"GET {W}/history", "HistoryQuery", "days=%2B7&pr=%2B7")
q(f"GET {W}/history/stats", "HistoryQuery", "days=7&outcome=ejected&before=1&pr=0")
q(f"GET {W}/history/review", "HistoryQuery", "days=7&repo=o%2Fr")
q(f"GET {P}/next", "NextQuery", "after=n-7-3&wait=50&for_daemon=true")
q(f"GET {W}/builds", "ListBuilds", "mine=true&daemon=d")
q(f"GET {B}/task", "GetBuildTask", "claim=11&daemon=d")
q("GET /api/v1/repos/:owner/:name/pulls", "PullsQuery", "numbers=1%2C2")
q("GET /setup/callback", "CodeQuery", "code=c&state=s")
q("GET /setup/installed", "InstallQuery", "installation_id=1")
q("GET /auth/login", "LoginQuery", "installation_id=1")
q("GET /auth/callback", "CodeQuery", "error=access_denied")
q("GET /oauth/authorize", "AuthorizeQuery", "response_type=code&client_id=mcp_abc&user_code=ABCD&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcb&state=s&code_challenge=x&code_challenge_method=S256")
q("GET /oauth/consent", "ConsentQuery", "request=r")
q("POST /oauth/token", "TokenForm", "grant_type=authorization_code&code=c&code_verifier=v", "form")
q("POST /oauth/consent", "Answer", "request=r&decision=allow", "form")
# Queries the Rust refuses.
for route, ty, text in [(f"GET {W}/history", "HistoryQuery", "days=abc"), (f"GET {W}/history", "HistoryQuery", "days=4294967296"),
                        (f"GET {W}/history/stats", "HistoryQuery", "days=7&outcome=bogus"), (f"GET {W}/history/review", "HistoryQuery", "days=7&before=x"),
                        (f"GET {W}/events", "EventsQuery", "repo=o%2Fr&pr=-1"), (f"GET {W}/builds", "ListBuilds", "mine=yes"),
                        (f"GET {P}/next", "NextQuery", "wait=1.5"), (f"GET {B}/task", "GetBuildTask", "claim=18446744073709551616"),
                        ("POST /oauth/consent", "Answer", "request=r&decision=maybe")]:
    q(route, ty, text, "form" if ty == "Answer" else "query")

# Generated from every request above (marked `variant`): each of its keys,
# at any depth, absent; each JSON value `null`; each query or form value empty. The Rust's own
# type gives each one's verdict, and the route's schema must give the same.
from urllib.parse import parse_qsl, urlencode, quote

def paths(v, at=()):
    if isinstance(v, dict):
        for k, x in v.items():
            yield at + (k,)
            yield from paths(x, at + (k,))
    elif isinstance(v, list):
        for i, x in enumerate(v):
            yield from paths(x, at + (i,))

def edit(v, at, how):
    if len(at) == 1:
        if how == "absent":
            return {k: x for k, x in v.items() if k != at[0]}
        return {**v, at[0]: None}
    head = at[0]
    if isinstance(v, list):
        return [edit(x, at[1:], how) if i == head else x for i, x in enumerate(v)]
    return {**v, head: edit(v[head], at[1:], how)}

base = [x for x in F if x["part"] in ("payload", "query", "form")]
for x in base:
    if x["part"] == "payload":
        v = json.loads(x["json"])
        if v is None:
            continue
        for at in paths(v):
            if isinstance(at[-1], int):
                continue
            for how in ("absent", "null"):
                F.append({**x, "variant": f"{'.'.join(map(str, at))} {how}", "json": j(edit(v, at, how))})
    else:
        pairs = parse_qsl(x["json"], keep_blank_values=True)
        for k, _ in pairs:
            for how in ("absent", "empty"):
                kept = [(a, ("" if a == k else b)) for a, b in pairs if not (how == "absent" and a == k)]
                F.append({**x, "variant": f"{k} {how}", "json": urlencode(kept, quote_via=quote)})

with open("bodies.jsonl", "w") as f:
    for x in F:
        f.write(json.dumps(x, ensure_ascii=False) + "\n")
print(len(F), "fixtures")
