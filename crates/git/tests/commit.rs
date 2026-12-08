#![cfg(test)]

use std::path::Path;
use std::process::Command;

use mergepatrol_git::Git;

fn sh(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(dir)
        .env("GIT_AUTHOR_NAME", "Ada")
        .env("GIT_AUTHOR_EMAIL", "ada@example.com")
        .env("GIT_COMMITTER_NAME", "Ada")
        .env("GIT_COMMITTER_EMAIL", "ada@example.com")
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

#[tokio::test]
async fn a_fix_commits_the_verified_contents_of_tracked_and_named_files() {
    let tmp = tempfile::tempdir().unwrap();
    let wt = tmp.path();
    sh(wt, &["init", "-q", "-b", "main"]);
    std::fs::write(wt.join("a.txt"), "before\n").unwrap();
    std::fs::write(wt.join("gone.txt"), "obsolete\n").unwrap();
    sh(wt, &["add", "a.txt", "gone.txt"]);
    sh(wt, &["commit", "-q", "-m", "root"]);
    let root = sh(wt, &["rev-parse", "HEAD"]);

    // The agent fixes a tracked file, adds a module, and runs checks that leave output.
    std::fs::write(wt.join("a.txt"), "fixed\n").unwrap();
    std::fs::remove_file(wt.join("gone.txt")).unwrap();
    std::fs::write(wt.join("[part].txt"), "the fix\n").unwrap();
    std::fs::write(wt.join("coverage.out"), "the agent's check output\n").unwrap();
    std::fs::write(wt.join("p.txt"), "another file\n").unwrap();
    sh(wt, &["add", "--", "coverage.out"]);
    let selected = Git.fix_tree(wt, &["./[part].txt".into()]).await.unwrap();

    // MergeLoop's verify command cleans previous output before running successfully.
    std::fs::remove_file(wt.join("coverage.out")).unwrap();
    std::fs::write(wt.join("[part].txt"), "formatted\n").unwrap();
    Git.commit(wt, &selected, "fix: repair a")
        .await
        .expect("a successful verify that cleans output must not prevent the fix commit");

    assert_eq!(
        Git.changed_files(wt, &root, "HEAD").await.unwrap(),
        ["[part].txt", "a.txt", "gone.txt"]
    );
    assert_eq!(sh(wt, &["show", "HEAD:a.txt"]), "fixed");
    assert_eq!(sh(wt, &["show", "HEAD:[part].txt"]), "formatted");
}
