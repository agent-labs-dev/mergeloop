// The fields of a delivery the event table reads, and nothing else: the shape `pick` keeps.
import { CONFIG_PATHS } from "./config.ts";
import { among, array, object, scalar } from "./json.ts";

const commitFiles = among(CONFIG_PATHS);

/** Every field any row of the table reads. A field not here is never made. */
export const SHAPE = object({
  action: scalar,
  ref: scalar,
  sha: scalar,
  installation: object({ id: scalar }),
  repository: object({ id: scalar, full_name: scalar, default_branch: scalar }),
  commits: array(object({ added: commitFiles, removed: commitFiles, modified: commitFiles })),
  pull_request: object({
    number: scalar,
    state: scalar,
    head: object({ sha: scalar, repo: object({ full_name: scalar }) }),
  }),
  label: object({ name: scalar }),
  check_run: object({ head_sha: scalar }),
  check_suite: object({ head_sha: scalar, pull_requests: array(object({ number: scalar })) }),
  workflow_run: object({ head_sha: scalar }),
  repositories_removed: array(object({ id: scalar, full_name: scalar })),
});
