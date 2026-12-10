import { fileURLToPath } from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";

// Alchemy reads a relative `migrations` path from the process's cwd, which differs between
// `alchemy` at the workspace root and vitest in this package: anchor it to this file.
export const Database = Cloudflare.D1.Database("Database", {
  migrations: fileURLToPath(new URL("../migrations", import.meta.url)),
});
