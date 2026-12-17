// The dashboard in the Worker's deploy: what the asset layer answers before the Worker is the
// built files alone, by name, derived from the dashboard's own sources; every route of the API
// and every page runs the Worker first.
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RoutesApi } from "@mergeloop/api/routes";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { describe, expect, it } from "vitest";
import { ASSETS_DIR, builtNames, UI_DIR, UI_OUT, workerFirst } from "../src/Dashboard.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const publicDir = `${root}${UI_DIR}/public`;
const dist = `${root}${UI_DIR}/${UI_OUT}`;
const built = builtNames(publicDir);

/** Whether `path` is answered by the asset layer first, as Cloudflare reads `rules`. */
const assetFirst = (rules: ReadonlyArray<string>, path: string): boolean =>
  rules.some((r) => {
    if (!r.startsWith("!/")) return false;
    const rule = r.slice(1);
    return rule.endsWith("/*") ? path.startsWith(rule.slice(0, -1)) : path === rule;
  });

/** Every route's path, as the API declares it. */
const routes = Object.values(RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)
  .flatMap((g) => Object.values(g.endpoints))
  .map((e) => (e as { path: string }).path);

describe("the dashboard's built files, served before the Worker", () => {
  it("are Vite's bundles and each entry of the dashboard's public files, by name", () => {
    expect(built[0]).toEqual({ name: ASSETS_DIR, dir: true });
    expect(built.slice(1).map((b) => b.name)).toEqual(
      readdirSync(publicDir).sort((a, b) => a.localeCompare(b)),
    );
    const rules = workerFirst(built);
    expect(rules[0]).toBe("/*");
    for (const r of rules.slice(1)) expect(r).toMatch(/^!\/[^/]+(\/\*)?$/);
    expect(assetFirst(rules, "/assets/index-abc.js")).toBe(true);
    expect(assetFirst(rules, "/favicon.svg")).toBe(true);
    expect(assetFirst(rules, "/changelog/you-tab/needs-you.png")).toBe(true);
  });

  it("never take the page, a client route, nor any route of the API", () => {
    const rules = workerFirst(built);
    for (const path of ["/", "/index.html", "/acme/queue", "/auth/login", "/oauth/authorize"])
      expect(assetFirst(rules, path), path).toBe(false);
    expect(routes.length).toBeGreaterThan(20);
    for (const path of routes) expect(assetFirst(rules, path), path).toBe(false);
  });

  // Run where the dashboard was built (`pnpm build` in ui/): the names its build really holds.
  it.skipIf(!existsSync(dist))("are what a build of the dashboard holds, but its page", () => {
    const top = readdirSync(dist, { withFileTypes: true })
      .filter((e) => e.name !== "index.html")
      .map((e) => ({ name: e.name, dir: e.isDirectory() }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect([...built].sort((a, b) => a.name.localeCompare(b.name))).toEqual(top);
  });
});
