// Writes the repositories the git fixtures run on, each as a bundle of all its branches
// (`repos/<name>.bundle`), and `repos.json`, the commit each branch is at. Every commit has a
// fixed author, committer and time, so the same script makes the same commits. Run by
// `../regenerate.sh`.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const here = new URL(".", import.meta.url).pathname;
let clock = 1_700_000_000;

const make = (
  name: string,
  build: (
    git: (...args: Array<string>) => string,
    write: (f: string, s: string) => void,
    sh: (script: string) => string,
  ) => void,
) => {
  const dir = mkdtempSync(join(tmpdir(), `repo-${name}-`));
  const env = () => {
    clock += 60;
    return {
      PATH: process.env.PATH,
      HOME: dir,
      CLOCK: `${clock}`,
      GIT_AUTHOR_NAME: "Ada",
      GIT_AUTHOR_EMAIL: "ada@example.com",
      GIT_COMMITTER_NAME: "Ada",
      GIT_COMMITTER_EMAIL: "ada@example.com",
      GIT_AUTHOR_DATE: `${clock} +0000`,
      GIT_COMMITTER_DATE: `${clock} +0000`,
    };
  };
  const git = (...args: Array<string>) =>
    execFileSync("git", args, { cwd: dir, env: env() }).toString().trim();
  /** A shell script, for bytes an argument of `git` cannot carry. */
  const sh = (script: string) =>
    execFileSync("sh", ["-c", script], { cwd: dir, env: env() }).toString().trim();
  const write = (file: string, content: string) => writeFileSync(join(dir, file), content);
  git("init", "-q", "-b", "main");
  build(git, write, sh);
  const heads = git("for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads");
  git("bundle", "create", "-q", join(here, "repos", `${name}.bundle`), "--all");
  rmSync(dir, { recursive: true, force: true });
  return Object.fromEntries(heads.split("\n").map((l) => l.split(" ") as [string, string]));
};

const commit = (
  git: (...a: Array<string>) => string,
  write: (f: string, s: string) => void,
  file: string,
  content: string,
  message = `change ${file}`,
) => {
  write(file, content);
  git("add", file);
  git("commit", "-q", "-m", message);
};

mkdirSync(join(here, "repos"), { recursive: true });
const repos = {
  // The PR changes its own files; the trunk changes another: a clean rebase.
  linear: make("linear", (git, write) => {
    commit(git, write, "shared.txt", "1\n2\n3\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "pr.txt", "from the pr\n");
    commit(git, write, "pr2.txt", "more from the pr\n", "add pr2.txt\n\nWith a body.");
    git("mv", "shared.txt", "renamed.txt");
    git("commit", "-q", "-m", "rename shared.txt");
    git("checkout", "-q", "main");
    commit(git, write, "trunk.txt", "from main\n");
  }),
  // The PR's first commit and the trunk change the same line; its second does not conflict.
  conflict: make("conflict", (git, write) => {
    commit(git, write, "notes.txt", "notes\n");
    commit(git, write, "shared.txt", "a\nb\nc\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "shared.txt", "a\nfrom the pr\nc\n", "change b in the pr");
    commit(git, write, "other.txt", "other\n");
    git("checkout", "-q", "main");
    commit(git, write, "shared.txt", "a\nfrom main\nc\n", "change b on main");
  }),
  // The PR keeps up by merging the trunk in; the trunk then moves again.
  merged: make("merged", (git, write) => {
    commit(git, write, "shared.txt", "1\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "pr.txt", "pr\n");
    git("checkout", "-q", "main");
    commit(git, write, "trunk.txt", "trunk\n");
    git("checkout", "-q", "pr");
    git("merge", "-q", "--no-ff", "-m", "Merge main into pr", "main");
    commit(git, write, "pr.txt", "pr, again\n");
    git("checkout", "-q", "main");
    commit(git, write, "trunk2.txt", "trunk again\n");
  }),
  // A PR on a layer below it; the layer is replaced by one rebased onto the moved trunk.
  stack: make("stack", (git, write) => {
    commit(git, write, "shared.txt", "1\n");
    git("checkout", "-q", "-b", "layer");
    commit(git, write, "layer.txt", "layer\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "pr.txt", "pr\n");
    git("checkout", "-q", "main");
    commit(git, write, "trunk.txt", "trunk\n");
    git("checkout", "-q", "-b", "layer2");
    commit(git, write, "layer.txt", "layer, rebased\n", "the layer, rebased");
  }),
  // The PR's only change is already on the trunk.
  upstream: make("upstream", (git, write) => {
    commit(git, write, "shared.txt", "1\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "x.txt", "same\n");
    git("checkout", "-q", "main");
    commit(git, write, "x.txt", "same\n", "the same change on main");
  }),
  // The PR changes a line and puts it back; the trunk changes it: replayed, its first commit
  // conflicts, while a merge of the whole does not.
  revert: make("revert", (git, write) => {
    commit(git, write, "shared.txt", "a\nb\nc\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "shared.txt", "a\nfrom the pr\nc\n", "change b in the pr");
    commit(git, write, "shared.txt", "a\nb\nc\n", "put b back");
    commit(git, write, "pr.txt", "pr\n");
    git("checkout", "-q", "main");
    commit(git, write, "shared.txt", "a\nfrom main\nc\n", "change b on main");
  }),
  // A repository whose CI runs commands on a pull request, and sets no verify commands.
  ci: make("ci", (git, write) => {
    commit(git, write, "shared.txt", "1\n");
    execFileSync("mkdir", ["-p", ".github/workflows"], {
      cwd: git("rev-parse", "--show-toplevel"),
    });
    commit(
      git,
      write,
      ".github/workflows/ci.yml",
      "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n      - run: npm run lint\n",
    );
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "pr.txt", "pr\n");
    git("checkout", "-q", "main");
    commit(git, write, "trunk.txt", "trunk\n");
  }),
  // The PR adds a file whose name is not UTF-8, then a commit whose message is not, written as
  // Two of the PR's commits conflict with the trunk, one after the other.
  twice: make("twice", (git, write) => {
    commit(git, write, "shared.txt", "a\nb\nc\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "shared.txt", "a\nfrom the pr\nc\n", "change b in the pr");
    commit(git, write, "shared.txt", "a\nfrom the pr, again\nc\n", "change b again");
    git("checkout", "-q", "main");
    commit(git, write, "shared.txt", "a\nfrom main\nc\n", "change b on main");
  }),
  // it is: `git commit` would read such a message as Latin-1. No file of it is ever checked out.
  bytes: make("bytes", (git, write, sh) => {
    commit(git, write, "shared.txt", "1\n");
    git("checkout", "-q", "-b", "pr");
    sh(
      "b=$(printf x | git hash-object -w --stdin) && git update-index --add --cacheinfo 100644,$b,\"$(printf 'bad\\377.txt')\" && git commit -q -m 'add a name that is not UTF-8'",
    );
    sh(
      "c=$(printf 'tree %s\\nparent %s\\nauthor Ada <ada@example.com> %s +0000\\ncommitter Ada <ada@example.com> %s +0000\\n\\nhi\\377\\n' $(git rev-parse HEAD^{tree}) $(git rev-parse HEAD) $CLOCK $CLOCK | git hash-object -t commit -w --stdin) && git update-ref refs/heads/pr $c",
    );
    git("checkout", "-q", "-f", "main");
  }),
  // The PR's workflows: one that runs a command for a pull request; one that would, with a byte
  // that is not UTF-8 in it; one past what is read, with nothing in it to run; and a link to a
  // device that never ends.
  workflows: make("workflows", (git, write, sh) => {
    commit(git, write, "shared.txt", "1\n");
    git("checkout", "-q", "-b", "pr");
    const run = (cmd: string) =>
      `on: pull_request\\njobs:\\n  t:\\n    runs-on: x\\n    steps:\\n      - run: ${cmd}\\n`;
    sh(
      [
        "mkdir -p .github/workflows",
        `printf '${run("npm test")}' > .github/workflows/ci.yml`,
        `printf '${run("npm run bad")}# \\377\\n' > .github/workflows/bad.yml`,
        `{ printf 'on: pull_request\\n'; head -c 2097152 /dev/zero | tr '\\0' '#'; printf '\\n'; } > .github/workflows/big.yml`,
        "ln -s /dev/zero .github/workflows/zero.yml",
        "git add .github",
        "git commit -q -m 'workflows'",
      ].join(" && "),
    );
    git("checkout", "-q", "main");
    commit(git, write, "trunk.txt", "trunk\n");
  }),
  // A PR from a fork: the base repository holds it only as `refs/pull/42/head`.
  fork: make("fork", (git, write) => {
    commit(git, write, "shared.txt", "1\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "pr.txt", "pr\n");
    git("update-ref", "refs/pull/42/head", "pr");
    git("checkout", "-q", "main");
    commit(git, write, "trunk.txt", "trunk\n");
  }),
  // The PR changes a file the trunk deletes: a modify/delete conflict.
  deleted: make("deleted", (git, write) => {
    commit(git, write, "shared.txt", "a\nb\nc\n");
    git("checkout", "-q", "-b", "pr");
    commit(git, write, "shared.txt", "a\nfrom the pr\nc\n", "change b in the pr");
    git("checkout", "-q", "main");
    git("rm", "-q", "shared.txt");
    git("commit", "-q", "-m", "delete shared.txt");
  }),
  // A PR to review: two hunks in one file and a long one in another, a file added and one deleted,
  // a binary file, a name with a glob's characters in it, and a commit of the queue's agent among
  // the author's.
  review: make("review", (git, write, sh) => {
    const numbered = (n: number, tag = "") =>
      Array.from({ length: n }, (_, i) => `line ${i + 1}${tag}`).join("\n") + "\n";
    write("a.txt", numbered(40));
    write("long.txt", numbered(60));
    write("gone.txt", "gone\n");
    write("[x].txt", "bracket\n");
    write("x.txt", "plain x\n");
    sh("printf 'bin\\000ary\\n' > blob.bin");
    git("add", "-A");
    git("commit", "-q", "-m", "trunk");
    git("checkout", "-q", "-b", "pr");
    write(
      "a.txt",
      numbered(40)
        .replace("line 5\n", "line 5 changed\n")
        .replace("line 30\n", "line 30 changed\n"),
    );
    write(
      "long.txt",
      numbered(60).replace(/line (1[0-9]|2[0-9]|3[0-9])\n/g, "line $1 rewritten\n"),
    );
    write("new.txt", "a new file\nwith two lines\n");
    write("[x].txt", "bracket changed\n");
    git("rm", "-q", "gone.txt");
    git("add", "-A");
    git("commit", "-q", "-m", "the author's change");
    commit(
      git,
      write,
      "a.txt",
      numbered(40).replace("line 5\n", "line 5 changed\n").replace("line 30\n", "line 30 fixed\n"),
      "fix the check\n\nFixed-by: mergeloop, claude (claude-opus-5-5)",
    );
    // Named last, so that no commit's time moves: the PR's first commit, the author's.
    git("branch", "author", "pr~1");
    // After it, so the same holds: the trunk moved on, and merged into the author's commit, which
    // moves the PR's base past it.
    git("checkout", "-q", "-b", "trunk-moved", "main");
    commit(git, write, "x.txt", "plain x, moved\n", "the trunk moves on");
    git("checkout", "-q", "-b", "trunk-merged", "author");
    git("merge", "-q", "--no-ff", "-m", "merge the trunk", "trunk-moved");
    // A commit of the queue's agent before the approved one, and one after it.
    git("checkout", "-q", "-b", "queue-first", "main");
    commit(
      git,
      write,
      "x.txt",
      "plain x, fixed\n",
      "fix x\n\nFixed-by: mergeloop, claude (claude-opus-5-5)",
    );
    commit(git, write, "a.txt", numbered(40, " approved"), "the approved change");
    git("branch", "queue-first-approved");
    commit(
      git,
      write,
      "x.txt",
      "plain x, fixed again\n",
      "fix x again\n\nFixed-by: mergeloop, claude (claude-opus-5-5)",
    );
    git("checkout", "-q", "main");
  }),
  // A PR with no history in common with the trunk, whose CI names a check: a review cannot read
  // what it changes. Last, so that no other commit's time moves.
  unrelated: make("unrelated", (git, write) => {
    commit(git, write, "trunk.txt", "trunk\n");
    git("checkout", "-q", "--orphan", "pr");
    git("rm", "-rqf", ".");
    execFileSync("mkdir", ["-p", ".github/workflows"], {
      cwd: git("rev-parse", "--show-toplevel"),
    });
    commit(
      git,
      write,
      ".github/workflows/ci.yml",
      "on: pull_request\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n",
    );
    git("checkout", "-q", "main");
  }),
};
writeFileSync(join(here, "repos.json"), `${JSON.stringify(repos, null, 2)}\n`);
