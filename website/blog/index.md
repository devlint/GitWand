---
title: Blog — GitWand
description: Technical articles on Git workflows, AI-powered conflict resolution, and open-source development. Written by the team behind GitWand.
---

# Blog

<div class="blog-list">
  <a href="/blog/secret-committed-by-mistake" class="blog-card">
    <div class="blog-meta">December 29, 2026 · 12 min read</div>
    <h2 class="blog-title">A secret committed by mistake: catching it before the push, purging it after</h2>
    <p class="blog-excerpt">Before the push: what GitWand's local scanner actually catches, tested on 14 staged lines, and what <strong>no pattern-and-entropy scan can see</strong>: commit messages, history, hex keys at the default threshold, human passwords, PGP and encrypted key headers. After the push: <strong>revoke the key first</strong>, then <code>git filter-repo --sensitive-data-removal</code>, <code>git push --force --mirror</code>, the old clones that put the secret back, and what the forge still keeps.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/undo-merge-or-rebase" class="blog-card">
    <div class="blog-meta">December 22, 2026 · 11 min read</div>
    <h2 class="blog-title">After a conflict goes wrong: undoing a merge or a rebase, at each stage</h2>
    <p class="blog-excerpt">The right undo depends on where you are. Still in the operation: <code>--abort</code> throws away every resolution, staged or not, while <code>--quit</code> keeps everything and leaves the conflict in the index. Merge committed: <code>git reset --merge ORIG_HEAD</code>. Merge pushed: <code>git revert -m 1</code>, and why <strong>the next merge of that branch silently skips the reverted changes</strong>. Rebase finished: the branch reflog, not <code>HEAD</code>'s. Plus how to keep your resolutions with <code>git rerere</code> before aborting, and where GitWand's own undo falls short.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/merge-tools-compared" class="blog-card">
    <div class="blog-meta">December 15, 2026 · 13 min read</div>
    <h2 class="blog-title">Merge tools compared: Meld, KDiff3, Beyond Compare, P4Merge, VS Code, JetBrains and GitWand</h2>
    <p class="blog-excerpt">Seven tools for the moment Git says CONFLICT, compared on four questions: do you see the base, <strong>what does it resolve beyond what Git already merged</strong>, platforms and price (Beyond Compare's three-way merge is Pro only), and the exact <code>git mergetool</code> setup, from KDiff3's <code>--auto</code> to VS Code's built-in backend since Git 2.47. For each tool, what it does better than GitWand, and a tested answer to whether GitWand can be your mergetool: <strong>the desktop app cannot, the CLI only with <code>--ci</code> and <code>trustExitCode</code></strong>.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/git-on-windows-line-endings" class="blog-card">
    <div class="blog-meta">December 10, 2026 · 10 min read</div>
    <h2 class="blog-title">Git on Windows: choosing a client, and the conflicts Windows itself causes</h2>
    <p class="blog-excerpt">Four Windows-specific sources of diffs and conflicts nobody wrote: <strong>CRLF vs LF</strong> (<code>core.autocrlf</code>, <code>text=auto</code>, <code>eol</code>, <code>-X renormalize</code>), file names that differ only in case, the 260-character path limit (<code>core.longpaths</code>) and the executable bit. The setting behind each, the durable fix, what to check in a client because of them, and what GitWand does on Windows, including <strong>a CRLF bug I found, and fixed, while writing this</strong>.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/best-git-client-linux-2026" class="blog-card">
    <div class="blog-meta">December 1, 2026 · 10 min read</div>
    <h2 class="blog-title">The best Git client for Linux in 2026: an honest guide</h2>
    <p class="blog-excerpt">Eight clients you can actually install on Linux, compared on what matters there: .deb, .rpm, AppImage, Flatpak, Snap and the AUR, <strong>ARM64 builds</strong>, Wayland and the GPU, the Secret Service keyring, the runtime underneath and the licence. Prices and packages checked on vendor pages and Flathub, unconfirmed items marked, and for each tool what it does better than GitWand, including <strong>where GitWand stops on Linux</strong>: x86_64 only, no Flatpak.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/gitwand-mcp-setup" class="blog-card">
    <div class="blog-meta">November 24, 2026 · 9 min read</div>
    <h2 class="blog-title">Connecting GitWand MCP to your agent: Claude Code, Claude Desktop, Cursor, VS Code, Codex</h2>
    <p class="blog-excerpt">One stdio server, five config formats. The exact block for each client, checked against its own documentation in November 2026, including VS Code's move away from <code>.vscode/mcp.json</code> and Codex's TOML. Then a three-step test that proves the server sees the right repository, because <strong>a wrong working directory answers "No conflicted files." without any error</strong>, the failures that actually happen (<code>npx</code> not found, Node too old, a 10-second startup timeout), and the eight tools the agent gets.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/parallel-ai-agents-git-worktrees" class="blog-card">
    <div class="blog-meta">November 17, 2026 · 11 min read</div>
    <h2 class="blog-title">Running several AI agents in parallel with git worktree, without them stepping on each other</h2>
    <p class="blog-excerpt">A worktree gives each agent its own files, <code>HEAD</code> and index, but branches, <strong>the stash</strong>, config and hooks stay shared. The traps that only appear with several agents at once (dependencies, ports and containers, concurrent pushes, cleanup), then the part that decides whether the day was worth it: a pairwise <code>git merge-tree</code> check to find which agent branches collide, <code>gitwand preview</code> to see how much of each collision is real work, and a merge order that follows from it. Plus what GitWand does not do yet.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/lockfile-conflicts-by-ecosystem" class="blog-card">
    <div class="blog-meta">November 12, 2026 · 11 min read</div>
    <h2 class="blog-title">Lockfile conflicts: package-lock, pnpm-lock, yarn.lock, composer.lock, Cargo.lock — the right move for each</h2>
    <p class="blog-excerpt">Five package managers, five different answers. npm, pnpm and Yarn Berry merge a conflicted lockfile themselves once the manifest is fixed; Composer wants you to take one branch and <code>composer require</code> the other; Cargo's FAQ says to keep the other branch's lock and run any cargo command. The command, the traps for each (an immutable install in CI, <strong>a "fix" that upgrades every dependency</strong>), and what GitWand's regeneration plan actually runs, including the places where it does less than the package manager's own documentation.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/ai-agent-conflict-rules" class="blog-card">
    <div class="blog-meta">November 10, 2026 · 10 min read</div>
    <h2 class="blog-title">Letting an AI agent resolve Git conflicts without risk: what it must do, and what it must never do</h2>
    <p class="blog-excerpt">Any agent that can edit files can delete conflict markers; the risk is the operation around them. Nine rules, each mapped to a real tool of the GitWand MCP server: read the state, preview before applying, let a <strong>deterministic resolver that explains itself</strong> go first, set <code>min_confidence_score</code> explicitly, write through the tool that validates, <strong>never continue past a residual, never abort for the human</strong>, and stop with the context a person needs. Plus a block to paste into <code>AGENTS.md</code>, and four gaps we found in our own server while writing it.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/worktrees-step-by-step" class="blog-card">
    <div class="blog-meta">November 9, 2026 · 10 min read</div>
    <h2 class="blog-title">Git worktrees in GitWand, step by step</h2>
    <p class="blog-excerpt">A worktree is a second checkout of the same repository; <code>git worktree add</code> gives you the folder, not the <code>.env</code>, the containers or the URL that make it runnable. A walkthrough of GitWand 3.13's worktree lifecycle in the order you meet it: describe your environment once in <code>.gitwandrc</code>, trust its commands knowingly, create from a freshly fetched base, watch <code>setup</code>, let an agent work while <code>main</code> moves, <strong>merge back as a merge, rebase or squash</strong> through the usual preview, remove with a teardown that has to succeed, and restore from the Time Machine if you needed it after all.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/rebase-vs-merge-conflicts" class="blog-card">
    <div class="blog-meta">November 3, 2026 · 11 min read</div>
    <h2 class="blog-title">Rebase or merge: which one gives you fewer conflicts?</h2>
    <p class="blog-excerpt">A merge asks one three-way question about two end states; a rebase asks one per replayed commit, against a base that already contains your previous answers. That is why a rebase repeats a conflict exactly when <strong>your resolution differs from what the next commit expected</strong>, and why it can also skip one a merge cannot avoid. Three small reproducible scenarios with the stops counted, what <code>git rerere</code> removes (decisions, not pauses), and how GitWand drives a paused rebase: Continue, Skip, Abort, and an Auto-resolve loop that stops where you are needed.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/trivial-conflicts-taxonomy" class="blog-card">
    <div class="blog-meta">November 2, 2026 · 10 min read</div>
    <h2 class="blog-title">The conflicts you resolve by hand that were never decisions: a taxonomy</h2>
    <p class="blog-excerpt">Git gave up on the hunk; that does not mean there was a choice to make. A field guide to the shapes that only look like work, taken from the patterns GitWand's engine actually implements: same change, one side changed, deletion against an untouched block, non-overlapping edits, whitespace, reordering, pure insertions, volatile values, imports and lockfiles. One example hunk per type, the one-sentence check that makes each resolution safe, and <strong>where GitWand stops</strong>, including one gap we found while writing it.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/reading-git-conflict-markers" class="blog-card">
    <div class="blog-meta">October 13, 2026 · 8 min read</div>
    <h2 class="blog-title">Reading a Git conflict marker: ours, theirs, base, diff3 and zdiff3</h2>
    <p class="blog-excerpt">A reference for the few lines of text every merge tool is really reading. What sits between <code>&lt;&lt;&lt;&lt;&lt;&lt;&lt;</code>, <code>|||||||</code>, <code>=======</code> and <code>&gt;&gt;&gt;&gt;&gt;&gt;&gt;</code>, why ours and theirs swap during a rebase, and why the <strong>base</strong> section Git hides by default changes which question a hunk is asking. One real conflict shown in all three styles, the one config line to set (<code>merge.conflictStyle zdiff3</code>), and how GitWand's engine uses the base: the same hunk is <code>complex</code> without it and resolved with it.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v3-11-three-outcomes-not-two" class="blog-card">
    <div class="blog-meta">September 21, 2026 · 9 min read</div>
    <h2 class="blog-title">Three outcomes, not two: what went into GitWand v3.11</h2>
    <p class="blog-excerpt">The Conflict Predictor stopped predicting and started running the merge, stopping on what needs a person. But the work that changed the most code came from a two-line bug report about a button that lied: "Abort merge" reported success over a merge that was still there. The cause outlived the symptom — four git operations modelled three different ways, and a missing distinction underneath all of them. <strong>An operation ends three ways, not two:</strong> it completes, it halts on a further conflict, or it fails. Plus an audit that found the development server was telling manual QA a different story from the shipped app — eleven gaps, three live defects.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/webmcp-gitwand-merge-room" class="blog-card">
    <div class="blog-meta">September 1, 2026 · 8 min read</div>
    <h2 class="blog-title">What WebMCP is, and how GitWand built (as far as we can tell) the first Git tool on it</h2>
    <p class="blog-excerpt">MCP needs a server and a host app; WebMCP puts the tools on the page itself, callable by any agent already browsing it, no install, no API key. What the spec actually does (and where <code>document.modelContext</code> moved), plus how <code>gitwand.app/agent</code>'s three tools (<code>resolve_conflict</code>, <code>parse_git_error</code>, <code>list_cases</code>) turn a Git conflict into a shared <strong>Merge Room</strong> for humans and agents. Built for the <strong>WebMCP Challenge</strong>.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/best-git-gui-clients-2026" class="blog-card">
    <div class="blog-meta">August 26, 2026 · 9 min read</div>
    <h2 class="blog-title">The best Git GUI clients in 2026: an honest field guide</h2>
    <p class="blog-excerpt">Nine clients — GitHub Desktop, Fork, Sublime Merge, Tower, GitKraken, GitButler, Lazygit, Sourcetree and GitWand — organised by what each one is genuinely best at rather than by score, with prices and licences checked in August 2026 and the two figures we couldn't verify flagged as unverified. Written by the maker of one of them, disclosed in the first line, with a plain statement under every tool of what it does better than ours. Ends on the failure mode almost none of them address: <strong>the conflicted hunk that was never a decision</strong>.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/from-four-tools-to-one" class="blog-card">
    <div class="blog-meta">August 24, 2026 · 12 min read</div>
    <h2 class="blog-title">From four tools to one: rebuilding the Git workflow you already have</h2>
    <p class="blog-excerpt">Most people run Git across four applications: a desktop cockpit, a terminal, an IDE merge editor, and a browser tab. A tool-by-tool map of what each one buys you and where that same job lives in GitWand, with one PHP rebase played twice: the four-tool way, then end to end in GitWand (predictor first, <strong>Auto-resolve</strong> through the loop, merge editor for the one conflict that was ever real). Plus the receipts behind "deterministic", measured by replaying <strong>2,000 real merges</strong> (a residual of 104 hunks, and the two patterns that measurement talked us out of building), and the one job that should stay in your IDE.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/why-gitwand-is-rust-not-electron" class="blog-card">
    <div class="blog-meta">August 21, 2026 · 10 min read</div>
    <h2 class="blog-title">Why GitWand is Rust, not Electron: what native performance actually buys a Git client</h2>
    <p class="blog-excerpt">A tour of what's shipped since v3.5 (Commit Review, dev-loop and CI performance work, small UX fixes) through the architectural bet that makes them possible: Tauri 2 + Rust for everything that touches the OS, a deliberately portable TypeScript core for the deterministic conflict engine, and what that split is worth against Electron incumbents and paid cloud AI, real numbers included (a <strong>750ms to 30ms</strong> multi-repo status fetch via <code>rayon</code>).</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v3-5-pr-review-2-secrets-scanner" class="blog-card">
    <div class="blog-meta">July 10, 2026 · 9 min read</div>
    <h2 class="blog-title">PR Review 2.0, a local secrets scanner, and smarter PR badges: GitWand v3.5</h2>
    <p class="blog-excerpt">v3.5 rebuilds in-app PR review around a GitHub-standard keymap (<code>J</code>/<code>K</code> hunk navigation, viewed-file tracking, pending-review persistence) and a local, opt-in <strong>AI pre-review pipeline</strong> — multi-hop dependency + history context, confidence-scored findings, a generated PR summary. Plus a zero-network <strong>pre-commit secrets scanner</strong> (AWS/GCP/Azure/GitHub/Slack/Stripe/OpenAI/Anthropic tokens, JWTs, high-entropy literals), branch badges that finally drain past the first page of open PRs, and a real PR count on the dock.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v3-2-integrated-terminal-ai-tasks" class="blog-card">
    <div class="blog-meta">July 2, 2026 · 9 min read</div>
    <h2 class="blog-title">An integrated terminal built for AI agents, and a file editor in your Git client: GitWand v3.2</h2>
    <p class="blog-excerpt">v3.2 rebuilds the terminal panel on WebGL with typed agent tabs (<code>shell</code> / <code>claude</code> / <code>codex</code>, unread-output dots), and adds <strong>one-click AI tasks</strong>: a scratch worktree + a Claude Code tab, isolated from your working tree, with a managed merge-back-or-discard lifecycle. Plus a dockable File Explorer / Editor panel backed by CodeMirror 6, a Git Tree filter mode with <code>#PR</code> lookup, submodule update actions, and a rebase editor that accepts any ref.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-23-changes-tree-view" class="blog-card">
    <div class="blog-meta">June 18, 2026 · 6 min read</div>
    <h2 class="blog-title">A folder tree for your changes, and rebases that work in the real app: GitWand v2.23</h2>
    <p class="blog-excerpt">v2.23 gives the Changes sidebar a list/tree layout toggle with collapsible folders (persisted, auto-expanding to the selected file, built on a pure <code>useFileTree</code> composable), and puts stage/unstage/discard on every file <em>and</em> folder row behind one always-visible segmented control. Plus the fix that matters: interactive rebase now works in the <strong>packaged</strong> desktop app — a real <code>git_interactive_rebase</code> command replaces a dev-only HTTP endpoint that went nowhere in production — and branch pickers list branches by most-recent commit.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-20-scratch-worktree-conflict-predictor" class="blog-card">
    <div class="blog-meta">June 17, 2026 · 9 min read</div>
    <h2 class="blog-title">Resolve in a scratch worktree, and predict rebase & cherry-pick conflicts: GitWand v2.20</h2>
    <p class="blog-excerpt">v2.20 adds a scratch worktree for isolated conflict resolution — spin up a throwaway <code>gitwand-scratch-&lt;timestamp&gt;</code> worktree, resolve away from your live checkout, bring it back in one click or discard it, with automatic cleanup. And it extends the Conflict Predictor to <strong>rebase</strong> (per-commit replay, not a squashed guess) and <strong>cherry-pick</strong> — side-effect-free, across the desktop app, the <code>gitwand_preview_merge</code> MCP tool, and a new <code>gitwand preview</code> CLI command.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-19-github-oauth-azure" class="blog-card">
    <div class="blog-meta">June 16, 2026 · 12 min read</div>
    <h2 class="blog-title">Sign in with GitHub & Azure DevOps, and open cross-fork PRs: GitWand v2.19</h2>
    <p class="blog-excerpt">v2.19 takes the PR workflow off the <code>gh</code> CLI. OAuth device-flow sign-in for GitHub and Azure DevOps with tokens kept in the OS keychain, Azure DevOps as a first-class forge backed by the REST API (PR lifecycle, threaded comments, branch-policy CI checks, reviewer votes), and cross-fork pull requests that target the upstream parent — fork PRs even show up in your list. Plus a backend performance pass: async commands, a stale-while-revalidate PR cache, and a libgit2 status fast-path.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-14-forge-completeness" class="blog-card">
    <div class="blog-meta">May 20, 2026 · 11 min read</div>
    <h2 class="blog-title">Inline GitLab discussions, Bitbucket CI checks, and forge-agnostic intelligence: GitWand v2.14</h2>
    <p class="blog-excerpt">v2.14 closes the <code>ForgeNotImplementedError</code> stubs from v2.10. GitLab gets diff-line comment anchoring via the Discussions API, Bitbucket gets CI status checks and draft-to-ready conversion, all three forges get <code>updateComment</code> and <code>deleteComment</code>, and the conflict preview and hotspot analysis become forge-agnostic. Plus a side-by-side with Linear Diffs, which launched the same week.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-13-ai-inline-suggestions" class="blog-card">
    <div class="blog-meta">May 18, 2026 · 14 min read</div>
    <h2 class="blog-title">AI code review in your PR diff: how GitWand v2.13 works</h2>
    <p class="blog-excerpt">Per-hunk AI critique with a four-tier verdict (ok / nit / suggestion / risk), an inline suggestion editor that stages GitHub suggestion blocks without leaving the diff, and named AI prompt presets for commit messages. The architecture, UX decisions, and prompt engineering behind all three.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-10-forge-integrations" class="blog-card">
    <div class="blog-meta">May 14, 2026 · 13 min read</div>
    <h2 class="blog-title">GitWand now works with GitHub, GitLab & Bitbucket</h2>
    <p class="blog-excerpt">v2.10 breaks out of the GitHub silo. A <code>ForgeProvider</code> abstraction routes the entire PR panel to the right backend with zero config — GitLab via the <code>glab</code> CLI, Bitbucket via REST v2 and OS keychain App Passwords, and a multi-account registry for personal + work accounts. Plus auto-detection from the remote URL, lazy-loaded provider chunks, and an honest account of what's still GitHub-only.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-9-launchpad" class="blog-card">
    <div class="blog-meta">May 12, 2026 · 12 min read</div>
    <h2 class="blog-title">Launchpad: GitWand's cross-repo dashboard</h2>
    <p class="blog-excerpt">The v2.9 release ships a single full-screen view aggregating WIP, PRs, Issues, and Team activity across every repo in your workspace. Four tabs, pin and snooze with localStorage, <code>⌘L</code> from anywhere, lazy Team tab to keep first open snappy, and the design pass that finally aligns the panel with the rest of the app.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/v2-5-llm-fallback" class="blog-card">
    <div class="blog-meta">May 11, 2026 · 14 min read</div>
    <h2 class="blog-title">Why we made LLM resolution opt-in (and how): GitWand v2.5</h2>
    <p class="blog-excerpt">The new <code>llm_proposed</code> pattern sits at priority 998, off by default. Why opt-in, why the v2.4 post-merge validator is the gate, why <code>@gitwand/core</code> still ships zero <code>fetch()</code> calls — and the MCP path that needs no API key.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/agent-sessions-automations-v2-8" class="blog-card">
    <div class="blog-meta">May 2, 2026 · 18 min read</div>
    <h2 class="blog-title">Hooks, workspaces, agent sessions, and automations: what went into GitWand v2.7 and v2.8</h2>
    <p class="blog-excerpt">Git hooks manager, multi-repo workspaces, worktree quick-create (⌘⇧N), cross-platform AI agent detection with lsof and /proc/cwd, a daemonless automation scheduler, and conflict resolution memory — six features across two releases.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/state-of-merge-conflict-resolution-2026" class="blog-card">
    <div class="blog-meta">Apr 26, 2026 · 12 min read</div>
    <h2 class="blog-title">The state of automatic merge conflict resolution in 2026: a survey, and where GitWand is headed</h2>
    <p class="blog-excerpt">Five families of techniques, from RCS in 1986 to ConGra in 2024 — textual diff, AST-based structural merge, semantic merge, refactoring-aware tools, and LLMs. What's in GitWand today, and the v2 roadmap that follows the literature.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/claude-code-gitwand-ai-agents" class="blog-card">
    <div class="blog-meta">Apr 24, 2026 · 9 min read</div>
    <h2 class="blog-title">Pairing Claude Code with GitWand: letting AI agents ship without the merge nightmare</h2>
    <p class="blog-excerpt">How GitWand's MCP server closes the gap between an AI agent that can write code and one that can actually merge it — the preview-first pattern, the auto-resolve handoff, and where it still breaks.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/contributing-to-open-source-with-forks" class="blog-card">
    <div class="blog-meta">Apr 23, 2026 · 7 min read</div>
    <h2 class="blog-title">Contributing to open source with a fork: a GitWand walkthrough</h2>
    <p class="blog-excerpt">The fork → clone → upstream → PR workflow, step by step. How GitWand's triangular-workflow badge surfaces the right information at the right time — something GitHub Desktop still doesn't do.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/auto-merge-failure-modes" class="blog-card">
    <div class="blog-meta">Apr 23, 2026 · 8 min read</div>
    <h2 class="blog-title">How often does GitWand's auto-merge get it wrong? A catalog of known failure modes</h2>
    <p class="blog-excerpt">Honest per-pattern catalog of where the conflict classifier can be wrong, the structural safeguards that keep the blast radius small, and the design trade-offs behind each one.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/split-commit-by-hunks" class="blog-card">
    <div class="blog-meta">Apr 21, 2026 · 9 min read</div>
    <h2 class="blog-title">Splitting a commit by hunks: what went into GitWand v1.7.0</h2>
    <p class="blog-excerpt">How I added a hunk-level commit splitter to GitWand, why merge commits needed a hard block, and the patch-header bug that only surfaced on file creations.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/worktrees-submodules-auto-update" class="blog-card">
    <div class="blog-meta">Apr 20, 2026 · 8 min read</div>
    <h2 class="blog-title">Worktrees, submodules, and a broken auto-updater: what went into GitWand v1.6.3</h2>
    <p class="blog-excerpt">How I added Git worktree and submodule management to a Tauri desktop app, and fixed four silent bugs that were keeping auto-update from ever working.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/why-i-built-another-git-client" class="blog-card">
    <div class="blog-meta">Apr 20, 2026 · 8 min read</div>
    <h2 class="blog-title">Why I built another Git client</h2>
    <p class="blog-excerpt">There are already a dozen Git GUIs. Here's what was missing from all of them — and why I spent a year building GitWand anyway.</p>
    <span class="blog-read">Read article →</span>
  </a>
  <a href="/blog/automatic-merge-conflict-resolution" class="blog-card">
    <div class="blog-meta">Apr 20, 2026 · 10 min read</div>
    <h2 class="blog-title">How I built automatic merge conflict resolution: pattern classification and composite confidence scoring</h2>
    <p class="blog-excerpt">Pattern-based engine that auto-resolves trivial Git merge conflicts using classification, composite confidence scoring, and format-aware resolvers for JSON and Markdown.</p>
    <span class="blog-read">Read article →</span>
  </a>
</div>

<style>
.blog-list {
  margin-top: 2rem;
}
.blog-card {
  display: block;
  padding: 1.75rem 2rem;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  text-decoration: none !important;
  color: inherit;
  transition: border-color 0.2s, background 0.2s;
  margin-bottom: 1.25rem;
}
.blog-card:hover {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-bg-soft);
}
.blog-meta {
  font-size: 0.8rem;
  color: var(--vp-c-text-2);
  margin-bottom: 0.5rem;
  font-family: var(--vp-font-family-mono);
}
.blog-title {
  font-size: 1.15rem;
  font-weight: 600;
  margin: 0 0 0.6rem;
  line-height: 1.4;
  border: none;
  padding: 0;
}
.blog-excerpt {
  font-size: 0.9rem;
  color: var(--vp-c-text-2);
  margin: 0 0 1rem;
  line-height: 1.6;
}
.blog-read {
  font-size: 0.85rem;
  color: var(--vp-c-brand-1);
  font-weight: 500;
}
.blog-read:hover {
  text-decoration: underline;
}
</style>
