// Removes what the image tests keep: the images they tagged `mergeloop-images/…`, and their
// builder with its cache. Nothing else.
import { spawnSync } from "node:child_process";

const run = (argv) => spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
const images = run([
  "docker",
  "image",
  "ls",
  "--format",
  "{{.Repository}}:{{.Tag}}",
  "mergeloop-images/*",
])
  .stdout.split("\n")
  .filter((ref) => ref.startsWith("mergeloop-images/"));
if (images.length > 0) run(["docker", "image", "rm", ...images]);
run(["docker", "buildx", "rm", "mergeloop-images"]);
console.log(`removed ${images.length} images and the builder`);
