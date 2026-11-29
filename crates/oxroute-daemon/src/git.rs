use anyhow::{Context, Result};
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub patch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageDiff { pub before: bool, pub after: bool }

fn image_type(path: &str) -> Option<&'static str> {
    match Path::new(path).extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

async fn blob(root: &Path, commit: &str, path: &str) -> Result<Option<String>> {
    let entry = git(root, &["ls-tree", "-z", commit, "--", path]).await?;
    let Some((metadata, name)) = entry.trim_end_matches('\0').split_once('\t') else { return Ok(None) };
    let fields: Vec<_> = metadata.split(' ').collect();
    Ok((name == path && fields.len() == 3 && fields[1] == "blob")
        .then(|| fields[2].to_string()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub repository: String,
    pub remote: String,
    pub remote_url: String,
    pub branch: String,
    pub base_ref: String,
    pub base_commit: String,
    pub head_commit: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_base_commit: Option<String>,
}

async fn git(directory: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git").arg("--no-pager").arg("--literal-pathspecs")
            .arg("-C").arg(directory).args(args).env("GIT_OPTIONAL_LOCKS", "0")
            .kill_on_drop(true).output().await?;
    anyhow::ensure!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr).trim());
    Ok(String::from_utf8(output.stdout)?.trim_end_matches('\n').to_string())
}

async fn commit(root: &Path, reference: &str) -> Result<String> {
    git(root, &["rev-parse", "--verify", "--end-of-options", &format!("{reference}^{{commit}}")]).await
}

pub async fn capture(workspace: &Path, repository: &str, base: &str, remote: &str) -> Result<Snapshot> {
    let root = tokio::fs::canonicalize(repository).await?;
    let workspace = tokio::fs::canonicalize(workspace).await?;
    anyhow::ensure!(root.starts_with(workspace), "Repository must be inside the workspace");
    let top = git(&root, &["rev-parse", "--show-toplevel"]).await?;
    anyhow::ensure!(Path::new(&top) == root, "Specify the repository root");
    let branch = git(&root, &["symbolic-ref", "--short", "HEAD"]).await.context("Review requires a local branch")?;
    let bases = git(&root, &["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]).await?;
    let matches: Vec<&str> = bases.lines().filter(|reference| *reference == base || *reference == format!("refs/heads/{base}") || *reference == format!("refs/remotes/{base}")).collect();
    anyhow::ensure!(matches.len() == 1, "Specify one unambiguous base branch");
    let base = matches[0];
    anyhow::ensure!(base != format!("refs/heads/{branch}"), "Proposed changes must be on a separate branch");
    let remotes = git(&root, &["remote"]).await?;
    anyhow::ensure!(remotes.lines().any(|name| name == remote), "Specify an existing remote");
    let remote_url = git(&root, &["remote", "get-url", "--push", "--all", remote]).await?;
    anyhow::ensure!(remote_url.lines().count() == 1, "Review requires a single publication destination");
    if let Some((scheme, address)) = remote_url.split_once("://") {
        let credentials = address.split('/').next().unwrap_or("").rsplit_once('@')
            .is_some_and(|(user, _)| scheme != "ssh" || user.contains(':'));
        anyhow::ensure!(!credentials && !address.contains(['?', '#']), "Use a remote URL without embedded credentials or query parameters");
    }
    anyhow::ensure!(git(&root, &["status", "--porcelain", "--untracked-files=no"]).await?.is_empty(),
        "Commit tracked changes before presenting a review");
    let base_commit = commit(&root, base).await?;
    let head_commit = commit(&root, "HEAD").await?;
    let snapshot = Snapshot { repository: root.to_string_lossy().into(), remote: remote.into(), remote_url,
        branch, base_ref: base.into(), base_commit, head_commit, review_base_commit: None };
    anyhow::ensure!(!files(&snapshot).await?.is_empty(), "No committed changes to review");
    anyhow::ensure!(current(&snapshot).await?, "Repository changed while capturing the review; present it again");
    Ok(snapshot)
}

async fn paths(snapshot: &Snapshot) -> Result<Vec<String>> {
    let root = Path::new(&snapshot.repository);
    anyhow::ensure!(root.is_dir(), "Review worktree was removed; its diff is no longer available");
    anyhow::ensure!(Path::new(&git(root, &["rev-parse", "--show-toplevel"]).await?) == root,
        "Review worktree is no longer a repository root");
    let range = format!("{}...{}", snapshot.review_base_commit.as_ref().unwrap_or(&snapshot.base_commit), snapshot.head_commit);
    let names = git(&root, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", &range, "--"]).await?;
    Ok(names.split('\0').filter(|path| !path.is_empty()).map(String::from).collect())
}

pub async fn since_approval(snapshot: &mut Snapshot, previous_head: &str) {
    if previous_head != snapshot.head_commit && git(Path::new(&snapshot.repository),
        &["merge-base", previous_head, &snapshot.head_commit]).await.ok().as_deref() == Some(previous_head) {
        snapshot.review_base_commit = Some(previous_head.into());
    }
}

pub async fn files(snapshot: &Snapshot) -> Result<Vec<FileDiff>> {
    let root = Path::new(&snapshot.repository);
    let names = paths(snapshot).await?;
    let before = if names.iter().any(|path| image_type(path).is_some()) {
        git(root, &["merge-base", snapshot.review_base_commit.as_ref().unwrap_or(&snapshot.base_commit), &snapshot.head_commit]).await?
    } else { String::new() };
    let before = before.as_str();
    let range = format!("{}...{}", snapshot.review_base_commit.as_ref().unwrap_or(&snapshot.base_commit), snapshot.head_commit);
    let mut files = Vec::new();
    let range = range.as_str();
    let jobs: Vec<_> = names.iter().map(|path| async move {
        let patch = git(&root, &["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--unified=5", &range, "--", path]).await?;
        let image = if image_type(path).is_some() {
            let (old, new) = tokio::try_join!(blob(root, before, path), blob(root, &snapshot.head_commit, path))?;
            Some(ImageDiff { before: old.is_some(), after: new.is_some() })
        } else { None };
        Ok::<_, anyhow::Error>(FileDiff { path: path.into(), patch, image })
    }).collect();
    let mut patches = stream::iter(jobs).buffered(8);
    while let Some(file) = patches.try_next().await? {
        files.push(file);
    }
    Ok(files)
}

/// Read only a changed image from the pinned Git revision, never the worktree.
pub async fn image(snapshot: &Snapshot, path: &str, before: bool) -> Result<(tokio::process::Child, &'static str)> {
    let mime = image_type(path).context("Not a supported image file")?;
    anyhow::ensure!(paths(snapshot).await?.iter().any(|name| name == path), "Image is not part of this review");
    let root = Path::new(&snapshot.repository);
    let revision = if before {
        git(root, &["merge-base", snapshot.review_base_commit.as_ref().unwrap_or(&snapshot.base_commit), &snapshot.head_commit]).await?
    } else { snapshot.head_commit.clone() };
    let oid = blob(root, &revision, path).await?.context("Image is absent from this side of the review")?;
    let child = Command::new("git").arg("--no-pager").arg("-C").arg(root)
        .args(["cat-file", "blob", &oid]).env("GIT_OPTIONAL_LOCKS", "0")
        .stdout(std::process::Stdio::piped()).kill_on_drop(true).spawn()?;
    Ok((child, mime))
}

/// Read the complete proposed text without trimming whitespace or final newlines.
pub async fn editable(snapshot: &Snapshot, path: &str) -> Result<String> {
    let mut full = snapshot.clone();
    full.review_base_commit = None;
    anyhow::ensure!(paths(&full).await?.iter().any(|name| name == path), "File is not in this review");
    let root = Path::new(&snapshot.repository);
    let oid = blob(root, &snapshot.head_commit, path).await?.context("Deleted files cannot be edited; restore them in the repository first")?;
    let entry = git(root, &["ls-tree", "-z", &snapshot.head_commit, "--", path]).await?;
    anyhow::ensure!(entry.starts_with("100644 ") || entry.starts_with("100755 "), "Only regular text files can be edited");
    let size: usize = git(root, &["cat-file", "-s", &oid]).await?.parse()?;
    anyhow::ensure!(size <= 2 * 1024 * 1024, "Editor supports text files up to 2 MiB");
    let output = Command::new("git").arg("-C").arg(root).args(["cat-file", "blob", &oid]).kill_on_drop(true).output().await?;
    anyhow::ensure!(output.status.success(), "Could not read reviewed file");
    let text = String::from_utf8(output.stdout).context("File is not UTF-8 text")?;
    anyhow::ensure!(!text.contains('\0'), "Binary files cannot be edited as text");
    Ok(text)
}

/// Each edit gets an isolated branch. Never stage or overwrite the agent's worktree.
pub async fn edit(snapshot: &Snapshot, workspace: &Path, path: &str, text: &str) -> Result<Snapshot> {
    let original = editable(snapshot, path).await?;
    anyhow::ensure!(text != original, "No changes to save");
    anyhow::ensure!(text.len() <= 2 * 1024 * 1024 && !text.contains('\0'), "Provide UTF-8 text up to 2 MiB");
    let id = oxroute_core::model::new_id("edit");
    let branch = format!("review/{id}");
    let destination = tokio::fs::canonicalize(workspace).await?.join(format!("review-{id}"));
    let source = Path::new(&snapshot.repository);
    git(source, &["worktree", "add", "-b", &branch, destination.to_str().context("Invalid workspace path")?, &snapshot.head_commit]).await?;
    // The path came from ls-tree, which also excludes symlinks and submodules.
    let result = async {
        tokio::fs::write(destination.join(path), text).await?;
        git(&destination, &["add", "--", path]).await?;
        git(&destination, &["commit", "-m", &format!("Edit {path} during review"), "-m", "Apply the reviewer’s direct text edits in an isolated revision; preserve the original review and worktree."]).await?;
        let mut revised = snapshot.clone();
        revised.repository = destination.to_string_lossy().into();
        revised.branch = branch.clone();
        revised.head_commit = commit(&destination, "HEAD").await?;
        Ok(revised)
    }.await;
    if result.is_err() {
        let _ = git(source, &["worktree", "remove", "--force", destination.to_str().unwrap()]).await;
        let _ = git(source, &["branch", "-D", &branch]).await;
    }
    result
}

/// What one file changed between two commits of a repository.
pub async fn path_diff(root: &Path, from: &str, to: &str, path: &str) -> Result<String> {
    git(root, &["diff", from, to, "--", path]).await
}

#[derive(Serialize)]
pub struct FileContext { pub lines: Vec<String>, pub more: bool }

/// Read a small slice from the pinned review blob, never the working tree.
pub async fn context(snapshot: &Snapshot, path: &str, before: bool, start: usize, count: usize) -> Result<FileContext> {
    use tokio::io::AsyncBufReadExt;
    anyhow::ensure!(start > 0 && (1..=100).contains(&count), "Invalid context range");
    let root = Path::new(&snapshot.repository);
    anyhow::ensure!(paths(snapshot).await?.iter().any(|file| file == path), "File is not in this review");
    let revision = if before {
        git(root, &["merge-base", snapshot.review_base_commit.as_ref().unwrap_or(&snapshot.base_commit), &snapshot.head_commit]).await?
    } else { snapshot.head_commit.clone() };
    let Some(oid) = blob(root, &revision, path).await? else { return Ok(FileContext { lines: vec![], more: false }) };
    let mut child = Command::new("git").arg("-C").arg(root).args(["cat-file", "blob", &oid])
        .stdout(std::process::Stdio::piped()).kill_on_drop(true).spawn()?;
    let mut reader = tokio::io::BufReader::new(child.stdout.take().expect("Git stdout is piped")).lines();
    let mut lines = Vec::new();
    let mut at = 0;
    while let Some(line) = reader.next_line().await? {
        anyhow::ensure!(!line.contains('\0'), "Binary file has no text context");
        at += 1;
        if at < start { continue; }
        lines.push(line);
        if lines.len() > count { break; }
    }
    let more = lines.len() > count;
    if !more { anyhow::ensure!(child.wait().await?.success(), "Could not read review context"); }
    lines.truncate(count);
    Ok(FileContext { lines, more })
}

pub async fn current(snapshot: &Snapshot) -> Result<bool> {
    let root = Path::new(&snapshot.repository);
    let remote_args = ["remote", "get-url", "--push", "--all", &snapshot.remote];
    let (head, base, branch, remote, status) = tokio::try_join!(
        commit(root, "HEAD"), commit(root, &snapshot.base_ref),
        git(root, &["symbolic-ref", "--short", "HEAD"]),
        git(root, &remote_args),
        git(root, &["status", "--porcelain", "--untracked-files=no"]),
    )?;
    if head != snapshot.head_commit || branch != snapshot.branch || remote != snapshot.remote_url || !status.is_empty() {
        return Ok(false);
    }
    if base == snapshot.base_commit { return Ok(true); }
    // PR diffs use the common ancestor, not the moving target tip. Unrelated
    // upstream commits do not change the exact comparison the user reviewed.
    let saved_args = ["merge-base", "--all", &snapshot.head_commit, &snapshot.base_commit];
    let current_args = ["merge-base", "--all", &snapshot.head_commit, &base];
    let (saved, current) = tokio::try_join!(git(root, &saved_args), git(root, &current_args))?;
    Ok(saved.lines().collect::<std::collections::BTreeSet<_>>() == current.lines().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn context_reads_scoped_pinned_lines_and_preserves_whitespace() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("context-test"));
        tokio::fs::create_dir_all(&root).await.unwrap();
        git(&root, &["init", "-b", "main"]).await.unwrap();
        git(&root, &["config", "user.name", "Test"]).await.unwrap();
        git(&root, &["config", "user.email", "test@example.invalid"]).await.unwrap();
        git(&root, &["remote", "add", "origin", "https://example.invalid/repo.git"]).await.unwrap();
        let path = "context λ file.txt";
        let original: Vec<_> = (0..100).map(|n| format!("  line {n} λ  ")).collect();
        tokio::fs::write(root.join(path), original.join("\n")).await.unwrap();
        tokio::fs::write(root.join("unchanged.txt"), "unrelated").await.unwrap();
        git(&root, &["add", "."]).await.unwrap();
        git(&root, &["commit", "-m", "Base"]).await.unwrap();
        git(&root, &["checkout", "-b", "proposal"]).await.unwrap();
        let mut changed = original.clone(); changed[2] = "Changed".into();
        tokio::fs::write(root.join(path), changed.join("\n")).await.unwrap();
        git(&root, &["commit", "-am", "Change"]).await.unwrap();
        let snapshot = capture(&root, root.to_str().unwrap(), "main", "origin").await.unwrap();
        tokio::fs::write(root.join(path), "Uncommitted replacement").await.unwrap();
        let page = context(&snapshot, path, false, 9, 20).await.unwrap();
        assert_eq!(page.lines, changed[8..28]); assert!(page.more);
        let tail = context(&snapshot, path, false, 98, 20).await.unwrap();
        assert_eq!(tail.lines, changed[97..]); assert!(!tail.more);
        assert_eq!(context(&snapshot, path, true, 1, 4).await.unwrap().lines, original[..4]);
        assert!(context(&snapshot, path, false, 101, 20).await.unwrap().lines.is_empty());
        assert!(context(&snapshot, "unchanged.txt", false, 1, 20).await.is_err());
        assert!(context(&snapshot, "../outside", false, 1, 20).await.is_err());
        assert!(context(&snapshot, path, false, 0, 20).await.is_err());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn large_review_ranges_preserve_every_changed_file_and_line() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("large-review"));
        tokio::fs::create_dir_all(&root).await.unwrap();
        git(&root, &["init", "-b", "main"]).await.unwrap();
        git(&root, &["config", "user.name", "Test"]).await.unwrap();
        git(&root, &["config", "user.email", "test@example.invalid"]).await.unwrap();
        git(&root, &["remote", "add", "origin", "https://example.invalid/repo.git"]).await.unwrap();
        git(&root, &["commit", "--allow-empty", "-m", "Base"]).await.unwrap();
        git(&root, &["checkout", "-b", "proposal"]).await.unwrap();
        for index in 0..67 {
            git(&root, &["commit", "--allow-empty", "-m", &format!("Revision {index}")]).await.unwrap();
        }
        let content = "An interchangeable line of review content.\n".repeat(75_000);
        tokio::fs::write(root.join("large.txt"), &content).await.unwrap();
        tokio::fs::write(root.join("companion.txt"), "Another change.\n").await.unwrap();
        git(&root, &["add", "."]).await.unwrap();
        git(&root, &["commit", "-m", "Large change"]).await.unwrap();
        let result = capture(&root, root.to_str().unwrap(), "main", "origin").await;
        let snapshot = result.unwrap();
        let files = files(&snapshot).await.unwrap();
        assert_eq!(files.len(), 2);
        let patch = &files.iter().find(|file| file.path == "large.txt").unwrap().patch;
        assert_eq!(patch.lines().filter(|line| line.starts_with("+An interchangeable")).count(), content.lines().count());
        assert!(current(&snapshot).await.unwrap());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn review_is_immutable_and_approval_expires_when_publication_changes() {
        let root = std::env::temp_dir().join(oxroute_core::model::new_id("review-test"));
        tokio::fs::create_dir_all(&root).await.unwrap();
        git(&root, &["init", "-b", "main"]).await.unwrap();
        git(&root, &["config", "user.name", "Test"]).await.unwrap();
        git(&root, &["config", "user.email", "test@example.invalid"]).await.unwrap();
        git(&root, &["remote", "add", "origin", "https://example.invalid/repo.git"]).await.unwrap();
        tokio::fs::write(root.join("settings.txt"), "before\n").await.unwrap();
        let paths: Vec<_> = (0..12).map(|index| format!("file {index:02} λ\n.txt")).collect();
        for (index, path) in paths.iter().enumerate() {
            tokio::fs::write(root.join(path), format!("old-{index}\n")).await.unwrap();
        }
        git(&root, &["add", "."]).await.unwrap();
        git(&root, &["commit", "-m", "Initial"]).await.unwrap();
        git(&root, &["checkout", "-b", "proposal"]).await.unwrap();
        tokio::fs::write(root.join("settings.txt"), "after\n").await.unwrap();
        for (index, path) in paths.iter().enumerate() {
            tokio::fs::write(root.join(path), format!("new-{index}\n")).await.unwrap();
        }
        assert!(capture(&root, root.to_str().unwrap(), "main", "origin").await.is_err());
        git(&root, &["commit", "-am", "Change"]).await.unwrap();
        let before = git(&root, &["status", "--porcelain"]).await.unwrap();
        let snapshot = capture(&root, root.to_str().unwrap(), "main", "origin").await.unwrap();
        let diffs = files(&snapshot).await.unwrap();
        assert_eq!(diffs.len(), paths.len() + 1);
        assert!(diffs.windows(2).all(|pair| pair[0].path < pair[1].path));
        for (index, path) in paths.iter().enumerate() {
            let patch = &diffs.iter().find(|file| &file.path == path).unwrap().patch;
            assert!(patch.contains(&format!("-old-{index}\n")));
            assert!(patch.contains(&format!("+new-{index}")));
        }
        assert!(diffs.iter().find(|file| file.path == "settings.txt").unwrap().patch.contains("+after"));
        assert!(serde_json::to_value(&snapshot).unwrap().get("files").is_none());
        assert_eq!(git(&root, &["status", "--porcelain"]).await.unwrap(), before);
        assert!(current(&snapshot).await.unwrap());
        git(&root, &["remote", "set-url", "origin", "https://example.invalid/other.git"]).await.unwrap();
        assert!(!current(&snapshot).await.unwrap());
        git(&root, &["remote", "set-url", "origin", &snapshot.remote_url]).await.unwrap();
        tokio::fs::write(root.join("settings.txt"), "new revision\n").await.unwrap();
        assert!(!current(&snapshot).await.unwrap());
        git(&root, &["commit", "-am", "Revise"]).await.unwrap();
        assert!(!current(&snapshot).await.unwrap());
        let original = files(&snapshot).await.unwrap();
        let settings = &original.iter().find(|file| file.path == "settings.txt").unwrap().patch;
        assert!(settings.contains("+after"));
        assert!(!settings.contains("new revision"));
        let newer = capture(&root, root.to_str().unwrap(), "main", "origin").await.unwrap();
        git(&root, &["branch", "-f", "main", "HEAD"]).await.unwrap();
        assert!(!current(&newer).await.unwrap());
        let allowed = root.join("allowed");
        tokio::fs::create_dir_all(&allowed).await.unwrap();
        assert!(capture(&allowed, root.to_str().unwrap(), "main", "origin").await.is_err());
        tokio::fs::remove_dir_all(root).await.unwrap();
        assert!(files(&snapshot).await.unwrap_err().to_string().contains("worktree was removed"));
    }
}
