---
title: "A secret committed by mistake: catching it before the push, purging it after"
description: "Two halves of the same accident. Before: what GitWand's local pre-commit scanner actually matches, tested line by line, and what a pattern-and-entropy scan cannot see (hex keys, passwords, PGP key blocks, commit messages). After: revoke the key first, then rewrite history with git filter-repo --sensitive-data-removal, force-push, deal with other clones, and know what the forge still keeps. Every command checked against the official documentation and run on a test repository."
date: 2026-12-29
head:
  - - meta
    - property: og:title
      content: "A secret committed by mistake: catching it before the push, purging it after"
  - - meta
    - property: og:description
      content: "What a local pre-commit secrets scan catches and misses, tested on real inputs, then the order that matters once a key is in history: revoke, filter-repo, force-push, clean the clones, ask the forge."
---

# A secret committed by mistake: catching it before the push, purging it after

A token ends up in a commit. Sometimes you notice before `git push`, often you notice after, occasionally a bot notices for you. The two situations need different tools, and the second one has an order that people get backwards: they spend an hour rewriting history while the key is still valid.

This article covers both halves. The first is about the local scan that runs before a commit: what GitWand's scanner matches, tested on a throwaway repository, and the classes of secret that no pattern-and-entropy scan will see. The release notes that introduced the scanner are in [GitWand v3.5](/blog/v3-5-pr-review-2-secrets-scanner); this article does not repeat the feature tour, it looks at where the scan stops. The second half is the cleanup once the secret is in history, with commands taken from the [git-filter-repo manual](https://www.mankier.com/1/git-filter-repo), the [git-filter-branch page](https://git-scm.com/docs/git-filter-branch) and GitHub's guide to [removing sensitive data from a repository](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/removing-sensitive-data-from-a-repository), and run on test repositories (Git 2.43, git-filter-repo installed from PyPI).

## Part 1 — before the push

### What the scanner reads

GitWand's scanner looks at one thing: the lines **added** in the staged diff, as produced by `git diff --cached --unified=0 --no-textconv`. The same pure function in `@gitwand/core` serves the CLI and the dev build; the packaged desktop app runs a Rust copy of it, held in sync by a parity test.

That scope has consequences before any regex runs:

- **The commit message is not scanned.** A token pasted into the message goes through.
- **History is not scanned.** The scan answers "does this commit add a secret?", not "does this repository contain one?". A key committed last year is invisible to it.
- **Binary files are not scanned.** With `--no-textconv`, Git prints `Binary files differ` and no added lines.
- **Generated files are skipped by default**: `*.lock`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `*.min.js`, `*.min.css`, `*.map`, and anything under `dist/`, `build/` or `node_modules/`. The reason is in the source: without it, every `integrity: sha512-…` line of a lockfile would be flagged. The other side is that a secret written into one of those paths is not reported.

### Two detectors: patterns and entropy

The built-in catalogue has 14 patterns: AWS access key IDs and secret access keys (the latter only after the variable name), GCP API keys, Azure storage account keys and client secrets, GitHub classic and fine-grained tokens, GitLab tokens, Slack tokens, Stripe live secret keys, OpenAI and Anthropic keys, private key headers, and JWTs. Each has a severity: high for most, medium for Azure client secrets and JWTs.

Then, for every run of 20 or more characters from `A-Za-z0-9+/=_-` that no pattern already matched, it computes the Shannon entropy in bits per character. At or above the threshold (4.0 by default, settable from 0 to 8, 0 to switch it off) the token is reported as `high_entropy`, severity low.

Findings are redacted before they leave the scanner: three characters at each end, or all asterisks for a match shorter than 12 characters. The raw value is never printed.

### What it caught, and what it did not

I staged 14 one-line files in a test repository, with random values generated for the occasion, and ran `gitwand scan`:

| Staged line | Result |
|---|---|
| `GITHUB_TOKEN=ghp_` + 36 random characters | **high**, `github_pat_classic` |
| `AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE` | **high**, `aws_access_key_id` |
| `-----BEGIN PRIVATE KEY-----` | **high**, `private_key_header` |
| A 32-character random alphanumeric string in a `.ts` file | low, `high_entropy` |
| `"integrity": "sha512-…"` in a `.json` file that is not a lockfile | low, `high_entropy` (a false positive) |
| `"ghp_" + "<36 characters>"`, split across a concatenation | low, `high_entropy` on the second half, not as a GitHub token |
| A key starting `sk-proj-` with an underscore after 10 characters | low, `high_entropy`: the OpenAI pattern did not match |
| `DATABASE_URL=postgres://app:S3cr3tPassw0rd@db.internal:5432/app` | low, `high_entropy`, but on `DATABASE_URL=postgres`, not on the password |
| `-----BEGIN PGP PRIVATE KEY BLOCK-----` | **nothing** |
| `-----BEGIN ENCRYPTED PRIVATE KEY-----` | **nothing** |
| `-----BEGIN DSA PRIVATE KEY-----` | **nothing** |
| `DB_PASSWORD = "correct-horse-battery-staple"` | **nothing** |
| A 64-character random hex string, on its own | **nothing** |
| A 40-character hex commit hash | nothing (correctly) |

Three of the misses come from how the private-key pattern is written. It is `-----BEGIN (RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----`: a PGP secret key export ends its header with `KEY BLOCK-----`, so it does not match, and `ENCRYPTED` and `DSA` are not in the list. The built-in pattern is widened in the release that follows 3.15.6. On 3.15.6 and earlier, a pattern in `.gitwandrc` covers all three; in the same test repository this one caught every header above:

```json
{
  "secrets": {
    "patterns": [
      {
        "id": "any_private_key_block",
        "regex": "-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----",
        "severity": "high"
      }
    ]
  }
}
```

The plain `PRIVATE KEY` header is then reported twice, once by each pattern. That is noise, not a miss.

### The limits of a pattern-and-entropy scan

The other misses are not bugs; they are the shape of the method.

**A pattern only finds formats it knows.** Vendor-prefixed tokens (`ghp_`, `glpat-`, `xoxb-`) are the easy case, which is why vendors added prefixes. Anything without a prefix, or whose format changes, falls through to entropy at best, at low severity, as the `sk-proj-` line above did.

**Hexadecimal cannot reach the default threshold.** Shannon entropy is at most log2 of the alphabet size. Hex has 16 symbols, so its ceiling is exactly 4.0 bits per character, and a random hex string only gets there if every digit appears equally often, which in practice it never does. With the default threshold of 4.0, a hex-encoded key (a common format for webhook secrets and signing keys) standing alone or between quotes is not reported, however long. The exception is an accident of tokenization: `=` and `_` belong to the measured character set, so in a `.env` line such as `WEBHOOK_SECRET=<64 hex characters>` the variable name is measured together with the value, and its capital letters push the entropy over the threshold. I ran 1,000 random keys through the scanner in that form and all 1,000 were reported; as `const k = "<hex>"`, none were. Lowering the threshold catches the quoted form too, along with every SHA-1 and SHA-256 in your code and docs.

**Passwords chosen by people have low entropy per character.** `correct-horse-battery-staple` is a perfectly good password and looks like prose to a scanner. Nothing short of knowing which variables hold secrets will find it.

**Entropy needs length and contiguity.** Tokens shorter than 20 characters are not measured, and the token stops at any character outside `A-Za-z0-9+/=_-`. A password inside a connection URL is cut out by `:` and `@`; in the test above, the line was flagged only because the variable name and the scheme formed a 21-character run.

**False positives are part of the deal.** A base64 hash in a non-lockfile JSON file is reported. You can silence a path or a value through `secrets.ignore[]`, either a path glob or a `/regex/` tested against the matched value. Note that the "ignore this pattern" action in the app's findings dialog writes path globs, so it silences every pattern in those files, not just the one you clicked; the dialog lists the files before it does so.

None of this argues against a local scan. It argues against reading "no secrets detected" as "this commit is clean". The scan is a seatbelt for the obvious case, the pasted token with a known prefix, which is also the most common one.

### Where it runs, and how it can block

In the desktop app, the scan runs again at the moment you commit, on the current staged diff. If it finds anything, a dialog shows the count and offers **Commit anyway**. On its own, that is a confirmation, not a wall. If you also install the hook below, it runs on commits made from the app too, and it can still block after you click **Commit anyway**.

To cover commits made in a terminal, there is an opt-in pre-commit hook (Settings → Hooks). It runs:

```bash
npx --no-install @gitwand/cli scan --staged --strict --json
```

`--strict` turns any finding into exit code 1, which blocks the commit; `git commit --no-verify` skips it, as with any pre-commit hook. Two practical details:

- `--no-install` means `npx` will not download the CLI: it has to be installed already, in the project or globally. With neither, `npx` exits with an error and the hook blocks the commit. Up to 3.15.6 it does so with its standard message, "potential secrets in staged changes", even though no scan has run; the following release says that the scan could not run instead. A hook that is already installed keeps its old text until you remove it and install it again. For a team, add `@gitwand/cli` as a dev dependency of the project so it can always be resolved.
- Hooks live in `.git/hooks`, so they are per clone. Enabling it on your machine does nothing for a colleague's clone. For a team-wide guarantee, the check that cannot be skipped is on the server side, for example GitHub's push protection, which GitHub's own guide recommends.

You can also run the same scan by hand, or in CI on a staged tree: `gitwand scan` prints the findings and exits 0, `--strict` exits 1 when there are findings, and exit code 2 means Git could not be run and nothing was scanned.

## Part 2 — after the push

### Rule 1: revoke the key, then think about history

GitHub's guide puts it first, and it is the step that matters: if the data is a password, token or credential, revoke or rotate it. Once the old value no longer grants access, it is mostly harmless where it sits, and GitHub's guide says that in that case you generally do not need to rewrite history at all. Rewriting is for data that cannot be revoked: personal data, internal information, anything whose value is in being read.

The order matters because the rewrite is slow, disruptive and incomplete, as the rest of this section shows. A pushed secret should be treated as already read. Rotating takes minutes; the history cleanup can take a day, and during that day a valid key is still in every existing clone and fork.

If you do rewrite, rotate anyway. Nothing below can reach copies that were already fetched.

### Not filter-branch

The `git filter-branch` page in the Git documentation opens with a warning: it "has a plethora of pitfalls that can produce non-obvious manglings of the intended history rewrite", "its use is not recommended", and you should "use an alternative history filtering tool such as git filter-repo". git-filter-repo is a separate tool (a Python script), installed with your package manager or pip.

### Rewriting with git filter-repo

Start from a fresh clone. filter-repo refuses to run in a repository that does not look freshly cloned, to protect unpushed work; `--force` bypasses that check, and the manual warns against using it out of habit. For a local path, clone with `--no-local` instead.

To remove a file from every commit:

```bash
git clone https://github.com/OWNER/REPO.git
cd REPO
git filter-repo --sensitive-data-removal --invert-paths --path config/secrets.env
```

`--path` takes the full path in the repository, not just the file name. If the file was renamed at some point, give every old path too.

To replace a value wherever it appears in text files, leaving the files in place, put the expressions in a file outside the repository:

```text
PASTE-THE-LEAKED-VALUE-HERE==>REDACTED
regex:password\s*=\s*"[^"]+"==>password = "REDACTED"
```

```bash
git filter-repo --sensitive-data-removal --replace-text ../replacements.txt
```

Each line is a literal by default, or prefixed with `regex:` or `glob:`; the text after `==>` is the replacement, and without it the default is `***REMOVED***`. In the test repository, the token line came out as `TOKEN=REDACTED` in every commit that had it.

`--sensitive-data-removal` (git-filter-repo 2.47 or later, per GitHub's guide) does several things a plain run does not. It fetches all refs first, so refs outside branches and tags are cleaned too. It records which refs changed in `.git/filter-repo/changed-refs`. It reports the **first changed commit(s)**, which you will need below. And it keeps the `origin` remote: a plain filter-repo run removes it so you cannot push back by accident, but in my run with this flag `origin` was still there, and the tool ended by printing the next steps, starting with `git push --force --mirror origin`.

Before pushing, check the result with your own eyes. `git log --all -p -S'<part of the secret>'` should print nothing.

### Force-push, and what it costs

```bash
git push --force --mirror origin
```

GitHub's guide lists what follows from this, and it is worth reading before you run it:

- Every commit from the one that introduced the data onward gets a new hash.
- Commit and tag signatures are dropped by filter-repo.
- Branch protection that forbids force-pushes has to be lifted temporarily. On GitHub, pushes to `refs/pull/` fail, because those refs are read-only.
- Open pull requests should be merged or closed first; closed pull requests built on the old history lose their diff view.
- Anyone who keeps pushing to the affected branches during the cleanup risks losing work.
- Once it is pushed, there is no undo.

GitHub's guide suggests counting the affected pull requests before you push, with `grep -c '^refs/pull/.*/head$' .git/filter-repo/changed-refs`.

### Other clones put it back

Every clone made before the rewrite still has the secret, and the most likely way for it to come back is the ordinary one: someone runs `git pull` on an old clone, Git merges the two histories, and the next `git push` restores the commits you removed. In the test, the pre-rewrite clone still listed every old commit next to the new ones after a fetch.

The manual's preferred fix is that everyone deletes their clone and clones again. Otherwise, each person should delete their tags and run `git fetch --prune --tags`, rebase (not merge) their local branches onto the new history, then expire the reflog and collect garbage:

```bash
git reflog expire --expire=now --all
git gc --prune=now
git cat-file -t <first-changed-commit>
```

The manual warns that the first command also drops your stash entries. The last one is the check: an error means the old commit is gone; if it prints `commit`, the cleanup has to be repeated. The manual also says not to rerun the same filter-repo command in each clone, since it can produce different hashes.

### What the forge keeps

A force-push changes what the branches point to. It does not delete objects on the server. On the bare test repository, after the force-push, `git cat-file -t` on the old first changed commit still answered `commit`.

On GitHub, according to its guide, old commits remain reachable by SHA in cached views and through pull requests that reference them; forks keep their own copy, and GitHub cannot give you the contact details of fork owners. For data that cannot be revoked, the guide says to contact GitHub Support with the repository, the number of affected pull requests and the first changed commit(s), and to describe the kind of data without sending the data itself. Text quoted in pull request bodies or comments has to be edited separately.

Other forges have their own procedures; follow theirs rather than assuming GitHub's applies.

## What GitWand does, and does not, do here

GitWand helps with the first half: a local scan of the staged diff in the app, the same scan in `gitwand scan`, and an optional pre-commit hook for terminal commits, all without sending anything over the network. Part 1 lists what it misses; the PGP, encrypted and DSA key headers are a gap in the built-in pattern up to 3.15.6, which a `.gitwandrc` entry closes.

It does nothing for the second half. There is no history-scanning command, no history-rewrite feature, and its own force-push is a per-branch `--force-with-lease`, not the `--mirror` push the cleanup needs. That part happens in a terminal, with git-filter-repo, and the commands above are the ones I ran.

If a rewrite goes wrong on a branch, rather than over the whole repository, the reflog techniques in [undoing a merge or a rebase](/blog/undo-merge-or-rebase) apply. They will also tell you why the reflog cleanup step above matters: the reflog is exactly where an old commit survives.

## The short version

Before the push: the local scan catches known-prefix tokens and long random strings in the lines you add. It does not see commit messages, history, binary files, most hex keys at the default threshold, human passwords, or, up to 3.15.6, PGP, encrypted and DSA key headers unless you add a pattern. If you use the hook, install the CLI, in the project or globally.

After the push: revoke or rotate the key first. Then, if the data cannot be revoked, `git filter-repo --sensitive-data-removal` in a fresh clone, `git push --force --mirror origin`, every other clone deleted or cleaned, and the forge asked to drop what it still caches.
