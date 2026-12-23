//! Restore a snapshot as a new worktree (spec §9): a removed worktree, or a
//! task as it was before its merge-back, comes back next to the main
//! checkout without touching it.
//!
//! The new worktree is `<dir>/<name>-restored` on `restore/<name>`, started
//! from the snapshot's HEAD by the worktree service (so `include` runs and
//! it is recorded as a task, with the original base when the snapshot has
//! it). The snapshot's working tree, index and merge state then go on top,
//! with the same mechanics as the in-place restore. `setup` is the
//! frontend's, as for any new worktree.

use crate::git::snapshot::{apply_snapshot_state, list_snapshots_inner, Removal};
use crate::worktree::create::{create_worktree_in, CreateRequest, CreatedWorktree};
use crate::worktree::include::IncludeWarning;
use crate::worktree::record::{self, Kind};
use crate::worktree::settings::DirConsent;
use crate::worktree::slug;
use crate::worktree::tasks;
use std::path::Path;
use std::time::Duration;

/// The snapshot kinds that come from a worktree GitWand removed or merged.
pub(crate) const RESTORABLE_KINDS: &[&str] = &["removal", "merge-back-task"];

fn git(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = crate::git::git_cmd()
        .args(args)
        .current_dir(dir)
        .output()
        .map_err(|e| format!("cannot run git: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

pub(crate) fn restore_as_worktree(
    repo: &Path,
    id: &str,
    name: Option<&str>,
    consent: &DirConsent,
    fetch_timeout: Duration,
) -> Result<CreatedWorktree, String> {
    let main = crate::commands::worktree_trust::main_worktree_root(&repo.to_string_lossy())?;
    let snap = list_snapshots_inner(&main.to_string_lossy())?
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| format!("Snapshot {id} not found."))?;
    let wt = match (
        &snap.worktree,
        RESTORABLE_KINDS.contains(&snap.kind.as_str()),
    ) {
        (Some(wt), true) => wt.clone(),
        _ => return Err("This snapshot was not taken from a worktree GitWand removed.".into()),
    };
    let given = name.map(str::trim).filter(|n| !n.is_empty());
    let wanted = given.unwrap_or(&wt.name);
    let slug = slug::slugify(wanted)
        .ok_or_else(|| "The name needs at least one letter or digit.".to_string())?;
    let common = record::common_dir(&main)?;
    // The archived entries holding this snapshot: creating the worktree may
    // replace one (a restore landing on that entry's own path), and a failed
    // restore gives them back. Their name is the task's when none is given;
    // an unnamed task stays unnamed.
    let holders: Vec<tasks::TaskEntry> = tasks::load(&common)
        .map(|all| {
            all.into_iter()
                .filter(|e| e.snapshot_id.as_deref() == Some(id))
                .collect()
        })
        .unwrap_or_default();
    let task_name = given
        .map(str::to_string)
        .or_else(|| holders.iter().find_map(|e| e.name.clone()));

    // `restore/<name>`, or the smallest free suffix.
    let free = |b: &str| {
        git(
            &main,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{b}"),
            ],
        )
        .is_err()
    };
    let mut branch = format!("restore/{slug}");
    let mut n = 1;
    while !free(&branch) {
        n += 1;
        branch = format!("restore/{slug}-{n}");
    }

    let mut created = create_worktree_in(
        &main,
        CreateRequest {
            name: format!("{slug}-restored"),
            base: Some(snap.head_sha.clone()),
            branch: Some(branch.clone()),
            path: None,
            kind: Kind::Task,
            source: None,
        },
        consent,
        fetch_timeout,
    )?;
    let path = Path::new(&created.path).to_path_buf();

    // The original base, so merge-back and the "merged" rule see the task as
    // it was, not as starting from its own last state. A snapshot without one
    // (taken before v3.13 recorded it) gets where the task left the main
    // checkout's branch.
    let (base_ref, base_commit) = match snap.worktree_base.clone() {
        Some(b) => (b.base_ref, b.base_commit),
        None => {
            let on =
                git(&main, &["symbolic-ref", "--quiet", "--short", "HEAD"]).unwrap_or_default();
            let fork = git(&main, &["merge-base", "HEAD", &snap.head_sha])
                .unwrap_or(snap.head_sha.clone());
            (if on.is_empty() { fork.clone() } else { on }, fork)
        }
    };
    let restored = apply_snapshot_state(&created.path, &snap, &Removal::none()).and_then(|_| {
        if let Some(mut rec) = record::find(&common, &path) {
            rec.base_ref = base_ref.clone();
            rec.base_commit = base_commit.clone();
            record::upsert(&common, rec)?;
        }
        // Read by the scratch merge-back guard, like those `create` wrote.
        git(
            &main,
            &[
                "config",
                &format!("branch.{branch}.gitwandBase"),
                &base_commit,
            ],
        )?;
        git(
            &main,
            &[
                "config",
                &format!("branch.{branch}.gitwandSource"),
                &base_ref,
            ],
        )?;
        Ok(())
    });
    if let Err(e) = restored {
        if git(&main, &["worktree", "remove", "--force", &created.path]).is_err() {
            let _ = crate::worktree::forget::forget(&main, &path);
        }
        let _ = git(&main, &["branch", "-D", &branch]);
        let _ = record::remove(&common, &path);
        // The entry `create_worktree` added goes; the archived ones that held
        // the snapshot are back (creation replaced any at this path), so the
        // user can retry.
        let _ = tasks::forget_active_at(&common, &path);
        let _ = tasks::put_back(&common, &holders);
        return Err(format!("The snapshot could not be restored: {e}"));
    }
    // The task comes back under the name it had (none if it had none); the
    // archived entry that held this snapshot is replaced by the new one.
    let mut registry = tasks::upsert_created(&common, &path, task_name);
    if registry.is_ok() {
        registry = tasks::forget_snapshot(&common, id);
    }
    if let Err(e) = registry {
        created.warnings.push(IncludeWarning {
            path: "tasks.json".into(),
            reason: "registry".into(),
            detail: Some(format!("task registry not updated: {e}")),
        });
    }
    created.base.base_ref = base_ref;
    created.base.commit = base_commit;
    created.base.fetched_at = None;
    created.base.fallback_reason = None;
    created.base.fallback_detail = None;
    Ok(created)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::snapshot::create_snapshot_inner;
    use crate::process_tree::ProcInfo;
    use crate::worktree::create::create_worktree;
    use crate::worktree::remove::{prepare_removal, remove_worktree, RemoveOptions};
    use crate::worktree::test_support::{git_at, Away, TempRepo};
    use std::path::PathBuf;

    const T: Duration = Duration::from_secs(20);

    fn task(repo: &TempRepo, name: &str) -> PathBuf {
        let c = create_worktree(
            &repo.path,
            CreateRequest {
                name: name.into(),
                base: None,
                branch: None,
                path: None,
                kind: Kind::Task,
                source: None,
            },
            T,
        )
        .unwrap();
        PathBuf::from(c.path)
    }

    fn none(_: &Path) -> Result<Vec<ProcInfo>, String> {
        Ok(vec![])
    }

    /// Removes `wt` the way the app does and returns the removal snapshot id.
    fn remove(repo: &TempRepo, wt: &Path) -> String {
        let id = prepare_removal(&repo.path, wt, none)
            .unwrap()
            .snapshot
            .unwrap()
            .id;
        let opts = RemoveOptions {
            snapshot_id: Some(id.clone()),
            delete_branch: true,
            ..Default::default()
        };
        remove_worktree(&repo.path, wt, &opts, |_| vec![]).unwrap();
        id
    }

    #[test]
    fn restore_as_worktree_round_trip() {
        let repo = TempRepo::new();
        repo.write(".gitignore", ".env\n");
        repo.write(".gitwandrc", r#"{"worktree":{"include":[".env"]}}"#);
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "config"]);
        repo.write(".env", "SECRET=1\n");
        let wt = task(&repo, "fix");
        std::fs::write(wt.join("README.md"), "agent edit\n").unwrap();
        std::fs::write(wt.join("staged.txt"), "staged\n").unwrap();
        git_at(&wt, &["add", "staged.txt"]);
        std::fs::write(wt.join("new.txt"), "untracked\n").unwrap();
        let common = record::common_dir(&repo.path).unwrap();
        let original = record::find(&common, &wt).unwrap();
        repo.commit("main.txt", "main moves\n", "main moves");
        let id = remove(&repo, &wt);
        assert!(!wt.exists());

        let c = restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap();
        let path = PathBuf::from(&c.path);
        assert!(c.path.ends_with("fix-restored"), "{}", c.path);
        assert_eq!(c.branch, "restore/fix");
        assert_eq!(
            std::fs::read_to_string(path.join("README.md")).unwrap(),
            "agent edit\n"
        );
        assert_eq!(
            std::fs::read_to_string(path.join("new.txt")).unwrap(),
            "untracked\n"
        );
        assert_eq!(
            git_at(&path, &["diff", "--cached", "--name-only"]),
            "staged.txt"
        );
        assert_eq!(git_at(&path, &["rev-parse", "HEAD"]), original.base_commit);
        // `include` ran again: ignored files are not in snapshots.
        assert_eq!(
            std::fs::read_to_string(path.join(".env")).unwrap(),
            "SECRET=1\n"
        );
        let rec = record::find(&common, &path).unwrap();
        assert_eq!(rec.kind, Kind::Task);
        assert_eq!(
            (rec.base_ref, rec.base_commit),
            (original.base_ref, original.base_commit)
        );
    }

    /// A fresh worktree is a full checkout: the skip-worktree bits the
    /// snapshot recorded (a sparse checkout's, say) do not come back, or they
    /// would hide the edits made there.
    #[test]
    fn a_restored_worktree_does_not_take_the_recorded_skip_worktree_bits() {
        let repo = TempRepo::new();
        repo.write("local.yml", "v1\n");
        repo.git(&["add", "-A"]);
        repo.git(&["commit", "-q", "-m", "config"]);
        let wt = task(&repo, "fix");
        git_at(&wt, &["update-index", "--skip-worktree", "local.yml"]);
        std::fs::write(wt.join("README.md"), "agent edit\n").unwrap();
        let id = remove(&repo, &wt);

        let c = restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap();
        let path = PathBuf::from(&c.path);
        assert!(
            git_at(&path, &["ls-files", "-t", "local.yml"]).starts_with("H "),
            "the bit came back"
        );
        assert_eq!(
            std::fs::read_to_string(path.join("local.yml")).unwrap(),
            "v1\n"
        );
    }

    #[test]
    fn a_restored_task_with_commits_can_still_be_merged_back() {
        let repo = TempRepo::new();
        let wt = task(&repo, "agent");
        std::fs::write(wt.join("work.txt"), "agent\n").unwrap();
        git_at(&wt, &["add", "-A"]);
        git_at(&wt, &["commit", "-q", "-m", "agent work"]);
        let id = remove(&repo, &wt);
        let c = restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap();
        let common = record::common_dir(&repo.path).unwrap();
        let rec = record::find(&common, Path::new(&c.path)).unwrap();
        assert_eq!(
            c.base.commit, rec.base_commit,
            "the frontend sees the recorded base"
        );
        assert_eq!(
            repo.git(&[
                "config",
                "--get",
                &format!("branch.{}.gitwandBase", c.branch)
            ]),
            rec.base_commit
        );
        crate::commands::scratch::scratch_worktree_merge_back_impl(
            repo.path.to_string_lossy().to_string(),
            c.path.clone(),
            Some(false),
        )
        .expect("merge-back from main");
        assert_eq!(
            std::fs::read_to_string(repo.path.join("work.txt")).unwrap(),
            "agent\n"
        );
    }

    #[test]
    fn without_a_recorded_base_the_base_is_where_the_task_left_main() {
        let repo = TempRepo::new();
        let start = repo.git(&["rev-parse", "HEAD"]);
        let wt = task(&repo, "old");
        std::fs::write(wt.join("w.txt"), "w").unwrap();
        git_at(&wt, &["add", "-A"]);
        git_at(&wt, &["commit", "-q", "-m", "w"]);
        // A snapshot without `worktreeBase` (taken before it existed).
        let common = record::common_dir(&repo.path).unwrap();
        record::remove(&common, &wt).unwrap();
        let id = remove(&repo, &wt);
        let c = restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap();
        let rec = record::find(&common, Path::new(&c.path)).unwrap();
        assert_eq!(
            (rec.base_ref.as_str(), rec.base_commit.as_str()),
            ("main", start.as_str())
        );
    }

    #[test]
    fn restoring_twice_picks_free_names() {
        let repo = TempRepo::new();
        let wt = task(&repo, "fix");
        std::fs::write(wt.join("a.txt"), "a").unwrap();
        let id = remove(&repo, &wt);
        let a = restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap();
        let b = restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap();
        assert_eq!(b.branch, "restore/fix-2");
        assert_ne!(a.path, b.path);
        let c = restore_as_worktree(
            &repo.path,
            &id,
            Some("Other Name"),
            &DirConsent::default(),
            T,
        )
        .unwrap();
        assert_eq!(c.branch, "restore/other-name");
    }

    #[test]
    fn a_restore_undone_forgets_no_other_worktree() {
        let repo = TempRepo::new();
        let wt = task(&repo, "fix");
        std::fs::write(wt.join("a.txt"), "only in the snapshot").unwrap();
        let id = remove(&repo, &wt);
        let snaps = list_snapshots_inner(&repo.path.to_string_lossy()).unwrap();
        let commit = &snaps.iter().find(|s| s.id == id).unwrap().commit;
        let blob = repo.git(&["rev-parse", &format!("{commit}:a.txt")]);
        let object = repo.path.join(".git/objects").join(&blob[..2]);
        std::fs::remove_file(object.join(&blob[2..])).unwrap();
        let away = Away::new(&repo.path);
        let err =
            restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap_err();
        assert!(err.starts_with("The snapshot could not be"), "{err}");
        assert!(!repo.git(&["worktree", "list"]).contains("fix"));
        assert_eq!(repo.git(&["branch", "--list", "restore/*"]), "");
        away.assert_survives();
    }

    #[test]
    fn restore_refuses_a_snapshot_not_taken_from_a_worktree() {
        let repo = TempRepo::new();
        let snap = create_snapshot_inner(&repo.path.to_string_lossy(), "manual", "m")
            .unwrap()
            .unwrap();
        assert!(
            restore_as_worktree(&repo.path, &snap.id, None, &DirConsent::default(), T).is_err()
        );
        assert!(
            restore_as_worktree(&repo.path, "123-nope", None, &DirConsent::default(), T).is_err()
        );
        assert_eq!(repo.git(&["worktree", "list"]).lines().count(), 1);
    }

    /// Deletes the snapshot's index-info blob: applying its state then fails.
    fn break_snapshot(repo: &TempRepo, id: &str) {
        let snap_ref = format!("refs/gitwand/snapshots/{id}");
        let blob = repo.git(&["rev-parse", &format!("{snap_ref}^2:index-info")]);
        let obj = repo
            .path
            .join(".git/objects")
            .join(&blob[..2])
            .join(&blob[2..]);
        std::fs::remove_file(&obj).unwrap();
    }

    #[test]
    fn an_unnamed_task_comes_back_unnamed_and_a_named_one_named() {
        use crate::worktree::tasks::{self, TaskState};
        let repo = TempRepo::new();
        let common = record::common_dir(&repo.path).unwrap();
        let wt = task(&repo, "fix");
        let entry = tasks::load(&common).unwrap()[0].id.clone();
        tasks::rename(&common, &entry, None).unwrap();
        let id = remove(&repo, &wt);
        let c = restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap();
        let all = tasks::load(&common).unwrap();
        let e = all.iter().find(|e| e.path == c.path).unwrap();
        assert_eq!((e.state, e.name.as_deref()), (TaskState::Active, None));
        // A name given at restore is the task's.
        let wt2 = task(&repo, "other");
        let id2 = remove(&repo, &wt2);
        let c2 = restore_as_worktree(&repo.path, &id2, Some("Picked"), &DirConsent::default(), T)
            .unwrap();
        let all = tasks::load(&common).unwrap();
        let e = all.iter().find(|e| e.path == c2.path).unwrap();
        assert_eq!(e.name.as_deref(), Some("Picked"));
    }

    #[test]
    fn a_failed_restore_onto_its_own_archived_path_keeps_the_snapshot_entry() {
        use crate::worktree::tasks::{self, TaskState};
        let repo = TempRepo::new();
        let common = record::common_dir(&repo.path).unwrap();
        let wt = task(&repo, "fix");
        let first = remove(&repo, &wt);
        // Restored at `fix-restored`, then removed again: its archived entry
        // sits at the very path the next restore creates.
        let c = restore_as_worktree(&repo.path, &first, None, &DirConsent::default(), T).unwrap();
        let again = remove(&repo, Path::new(&c.path));
        let held = tasks::load(&common).unwrap();
        assert!(held
            .iter()
            .any(|e| e.snapshot_id.as_deref() == Some(again.as_str()) && e.path == c.path));
        break_snapshot(&repo, &again);
        // Under its name, as the workspace asks: `fix-restored` again.
        let err = restore_as_worktree(&repo.path, &again, Some("fix"), &DirConsent::default(), T)
            .unwrap_err();
        assert!(err.contains("could not be restored"), "{err}");
        let all = tasks::load(&common).unwrap();
        let e = all
            .iter()
            .find(|e| e.snapshot_id.as_deref() == Some(again.as_str()))
            .expect("the archived entry holding the snapshot is back");
        assert_eq!(e.state, TaskState::Archived);
        assert_eq!(e.name.as_deref(), Some("fix"));
        assert!(!all
            .iter()
            .any(|e| e.state == TaskState::Active && e.path == c.path));
    }

    #[test]
    fn a_failed_restore_leaves_no_active_task_and_keeps_the_archived_one() {
        use crate::worktree::tasks::{self, TaskState};
        let repo = TempRepo::new();
        let wt = task(&repo, "fix");
        let id = remove(&repo, &wt);
        // Break the snapshot after the worktree is created: its index
        // info blob is gone, so applying the state fails.
        let snap_ref = format!("refs/gitwand/snapshots/{id}");
        let blob = repo.git(&["rev-parse", &format!("{snap_ref}^2:index-info")]);
        let obj = repo
            .path
            .join(".git/objects")
            .join(&blob[..2])
            .join(&blob[2..]);
        std::fs::remove_file(&obj).unwrap();
        let err =
            restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap_err();
        assert!(err.contains("could not be restored"), "{err}");
        let common = record::common_dir(&repo.path).unwrap();
        let all = tasks::load(&common).unwrap();
        assert_eq!(all.len(), 1, "{all:?}");
        assert_eq!(all[0].state, TaskState::Archived);
        assert_eq!(all[0].snapshot_id.as_deref(), Some(id.as_str()));
    }

    #[test]
    fn restore_asks_about_a_folder_set_elsewhere() {
        let repo = TempRepo::new();
        let wt = task(&repo, "fix");
        let id = remove(&repo, &wt);
        repo.write(".gitwandrc", r#"{"worktree":{"dir":"../a/b"}}"#);
        let err =
            restore_as_worktree(&repo.path, &id, None, &DirConsent::default(), T).unwrap_err();
        let folder = err.strip_prefix("worktree-dir-unconfirmed: ").unwrap();
        assert!(!repo.sandbox.join("a").exists());
        let yes = DirConsent {
            confirmed: Some(folder.to_string()),
            ..Default::default()
        };
        let c = restore_as_worktree(&repo.path, &id, None, &yes, T).unwrap();
        assert_eq!(
            PathBuf::from(&c.path),
            repo.sandbox.join("a/b/fix-restored")
        );
    }
}
