@../CLAUDE.md

# src-tauri — Backend Rust (Tauri)

Ce répertoire est le backend Rust de l'application Tauri. `src/lib.rs` (1 977 lignes, mesuré le 2026-12-01) est le bootstrap : structs de données partagées et `generate_handler!` final (`git_binary()` et `safe_repo_path()` sont dans `src/git/cmd.rs`, le registre des dépôts ouverts dans `src/repo_registry.rs`). La logique applicative elle-même vit dans `src/commands/` : 349 `#[tauri::command]` répartis sur 30 modules (compte à jour dans `docs/v4/app-map.md` ; 35 fichiers, 51 141 lignes au total, mesuré le 2026-12-01 ; `curl_util.rs`, `image_proxy.rs`, `mod.rs`, `ops_fast_forward_tests.rs` et `pr_edit.rs` n'en déclarent aucune) — voir le détail plus bas. `src/git/` (5 953 lignes, mesuré le 2026-12-01) porte l'exécution git bas niveau, `src/types.rs` (1 347 lignes, mesuré le 2026-12-01) les types partagés. `src/main.rs` est un entry point minimal.

---

## Trust Boundaries — Modèle de sécurité

`lib.rs` définit 4 frontières de confiance explicites :

| # | Frontière | Règle |
|---|-----------|-------|
| 1 | **Filesystem** | Le dossier est un `RepoDir` (dépôt ouvert par l'utilisateur) ; tout chemin frontend passe par `safe_repo_path()` avant toute opération |
| 2 | **Exécution git** | Pas de shell string interpolation — UNIQUEMENT `.arg()` par argument |
| 3 | **Processus externes** | `gh`, `claude`, éditeurs — séparés des commandes git, permissions capabilities requises |
| 4 | **IPC** | Frontend seul, jamais exposé réseau |

---

## `safe_repo_path()` — Règle absolue

**Ne jamais bypasser ou contourner `safe_repo_path()`.**

Cette fonction valide que le chemin ne contient pas de `..` ni de composants permettant de sortir du répertoire de travail. Elle DOIT être appelée sur tout chemin fourni par le frontend avant toute opération filesystem.

```rust
// Correct — RepoDir refuse un dossier jamais ouvert, file() appelle safe_repo_path()
fn read_file(cwd: RepoDir, path: String) -> Result<String, String> {
    let safe = cwd.file(&path)?;
    std::fs::read_to_string(safe).map_err(|e| e.to_string())
}

// JAMAIS — path traversal possible
fn read_file(cwd: String, path: String) -> Result<String> {
    let full = PathBuf::from(&cwd).join(&path);  // DANGER
    std::fs::read_to_string(full)
}
```

---

## Exécution git — Règle anti-injection

**Jamais construire une commande git avec string interpolation ou `shell=true`.**

```rust
// Correct — chaque argument séparé
Command::new(git_binary())
    .arg("log")
    .arg("--oneline")
    .arg("-n")
    .arg("50")
    .current_dir(&cwd)
    .output()?;

// JAMAIS — injection possible
Command::new("sh")
    .arg("-c")
    .arg(format!("git log --oneline {}", user_input))  // INJECTION
    .output()?;
```

---

## Variables d'environnement et secrets

- Les API keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) ne doivent **jamais** apparaître dans les arguments de commande.
- Avant de spawner un process externe, strip toutes les variables sensibles de l'héritage si elles ne sont pas nécessaires.
- Ne jamais logger les variables d'environnement complètes dans les messages d'erreur.

---

## Structure du backend

`lib.rs` est organisé dans cet ordre :

1. Imports et structs de données partagées (`GitStatus`, `ConflictFile`, `CommitInfo`, etc.)
2. `run()` — `tauri::generate_handler![...]` qui enregistre les 349 commandes (compte à jour dans `docs/v4/app-map.md`)

Les commandes elles-mêmes vivent dans `src/commands/`, un fichier par domaine
(le nombre de `#[tauri::command]` par module est dans `docs/v4/app-map.md`).

`src/git/` (5 953 lignes, mesuré le 2026-12-01) porte l'exécution git bas niveau, sans aucune commande
Tauri directe (`git/repo_lock.rs` documente le pattern `#[tauri::command]` en
commentaire, mais n'en déclare aucune — le lock est utilisé par les commandes de
`commands/`). `src/types.rs` (1 347 lignes, mesuré le 2026-12-01) porte les types partagés.

---

## Checklist — Ajouter une nouvelle commande Tauri

1. Implémenter la fonction avec `#[tauri::command]`
2. Si elle prend un dossier, le déclarer `cwd: RepoDir` ; pour un fichier, `cwd.file()` / `cwd.file_to_write()` (voir `AGENTS.md`)
3. L'enregistrer dans `.invoke_handler(tauri::generate_handler![...])` dans `run()`
4. Ajouter le wrapper TypeScript typé dans `apps/desktop/src/utils/backend.ts`
5. Depuis `apps/desktop`, lancer `node --experimental-strip-types scripts/ipc-permissions.mjs` : sans cela Tauri refuse la commande

---

## Plugins Tauri — Permissions

`capabilities/default.json` nomme ce que la page peut appeler : les domaines de `permissions/domains/` (générés, ne pas éditer) et chaque commande de plugin. Le plugin shell a été retiré ; un processus externe se lance depuis une commande Rust.

| Plugin | Permissions |
|--------|-------------|
| `tauri-plugin-dialog` | `dialog:allow-open`, `dialog:allow-save` |
| `tauri-plugin-global-shortcut` | `global-shortcut:allow-register` |
| `tauri-plugin-updater` | `updater:allow-check`, `updater:allow-download-and-install` |

---

## `Cargo.toml` — Règle `[[example]]` vs `[[bin]]`

Tout binaire secondaire (comme `parity-probe`) DOIT être déclaré sous `[[example]]`, jamais `[[bin]]`.

```toml
# Correct
[[example]]
name = "parity-probe"
path = "examples/parity_probe.rs"

# BRISE LE BUILD — tauri-bundler inclut tous les [[bin]] dans l'installeur
[[bin]]
name = "parity-probe"
```

Raison : tauri-bundler inclut automatiquement tous les `[[bin]]` dans l'installeur final. Les `[[example]]` ne sont pas touchés et ne sont pas construits par défaut.

Build manuel : `cargo build --example parity-probe` → `target/debug/examples/parity-probe`

---

## Dépendances Rust notables

**`cargo deny` (`deny.toml`) ignore des avis RustSec en s'appuyant sur ce que le
code n'appelle pas.** Tant que ces entrées restent dans `ignore`, ne pas
appeler `git2::Remote::list()` (RUSTSEC-2026-0183) ni lire
`final_signature()` / `orig_signature()` d'un hunk de blame
(RUSTSEC-2026-0184) ; sinon, retirer l'entrée et passer à `git2` 0.21. Chaque
entrée de `ignore` donne sa raison : la relire avant de toucher au code
qu'elle cite.

- `tauri 2.x` avec plugins séparés : `dialog`, `shell`, `global-shortcut`, `updater`, `process`
- `reqwest` + `tokio` sont tirés transitivement, pas en dépendance directe. Une
  seule version résolue (`reqwest 0.13`, rustls) : `tauri-plugin-updater` et
  notre fork `[patch.crates-io]` `devlint/tauri-plugin-aptabase` (branche
  `chore/reqwest-013-rustls`) partagent désormais le même
  `default-features = false` + `rustls-no-provider`, avec un provider crypto
  `ring` (pur Rust, sans compilation native) installé défensivement par les
  deux plugins. `libssl-dev`/`native-tls`/`openssl-sys` ont disparu du graphe
  (v3.6.6, P4.1).
- `tauri-plugin-aptabase` (télémétrie de lancement anonyme) est une dépendance
  **optionnelle**, gatée par la feature Cargo `telemetry` (défaut : absente) —
  `cargo check`/`cargo test`/`cargo build` en dev ne la compilent plus du tout.
  Tout build non-debug **doit** passer `--features telemetry` (voir
  `release.yml` / `ci.yml`'s `bundle-smoke`) : `lib.rs` a un `compile_error!`
  qui fait échouer la compilation d'un build non-debug qui l'omettrait, plutôt
  que de perdre silencieusement l'analytics (v3.6.6, P4.2).
- `serde` / `serde_json` pour la sérialisation des types vers le frontend
- `dirs 5` pour la résolution des chemins système
- `base64 0.22` pour l'encodage des contenus binaires

---

## Nettoyage disque `target/` — `cargo-sweep` (remédiation ponctuelle)

`target/` (11 GB mesurés, `debug` + `release`) grossit avec chaque worktree qui
lance `cargo` (`.claude/worktrees/…`, `git worktree add`) — un nouveau
`target/` de plusieurs GB apparaît par worktree, sans nettoyage automatique.

`cargo-sweep` (`cargo install cargo-sweep`) supprime les artefacts de build
inutilisés depuis N jours. Il s'invoque **depuis `apps/desktop/src-tauri`** (le
répertoire qui contient le `Cargo.toml`/`Cargo.lock` visé, pas la racine du
monorepo, qui n'a pas de `Cargo.toml`) :

```bash
cd apps/desktop/src-tauri
cargo sweep --time 14 --recursive
```

`--recursive` couvre aussi les `target/` de sous-répertoires (ex.
`target/rust-analyzer` créé par la config `.vscode/settings.json`, ou d'autres
worktrees si on pointe la commande sur leur propre `src-tauri`).

**Ceci est une commande à lancer ponctuellement, à la main, quand le disque est
sous pression — ce n'est pas un script npm ni un hook automatisé.** Ne pas
l'exécuter sur une machine où un autre build/agent est potentiellement en cours
(elle peut supprimer des artefacts qu'un build concurrent est en train
d'utiliser).

Repère utile : après l'étape `[profile.dev.package."*"] opt-level = 1`
(`Cargo.toml`), `target/debug` est invalidé d'un coup — c'est le moment idéal
pour lancer `cargo sweep` et récupérer l'espace de l'ancien `target/debug`.
