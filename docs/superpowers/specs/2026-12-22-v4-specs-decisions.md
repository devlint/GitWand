# Décisions à prendre — specs v4 du 22/12

13 specs, toutes « draft, not reviewed by the maintainer ». Rien ci-dessous n'est décidé : ce sont les recommandations des auteurs (et, quand c'est dit, de la relecture croisée). Entre parenthèses : la spec (`2026-12-22-v4-<nom>-design.md`) et le numéro de sa décision.

## Décidé le 28/12/2026

Validé par Laurent (« ok pour tout »). Ce bloc passe avant le reste du fichier.

- **Priorité de la 4.0 :** annoncer ce qui va se heurter, entre une tâche et sa cible puis entre tâches. Ne pas promettre que tout se règle seul. Premier plan : `../plans/2026-12-28-v4-task-meets-target.md`.
- **Dans la 4.0 :** `ipc-scoping-removals` (reste S3, la liste des commandes), `task-guardrails`, `session-control`, `commit-identity`, et la première tranche de `sidebar-pr-ci`. S'y ajoutent quatre morceaux courts : le nom du modèle (`session-attribution` A), la limite de temps au nettoyage (`task-environment` 1), l'inventaire et le test des boutons (`button-system` 0), les limites de taille et d'imports (`internals-rebuild` S0).
- **Après la 4.0 :** `diff-parser`, `bots-review-comments`, `agent-catalogue`, `worktrees-view-cleanup`, et le reste des quatre specs ci-dessus.
- **Garde-fous, tranches 2, 3 et 5 (décidé le 30/12) :** après la 4.0. La tranche 4 (détection) reste dans la 4.0.
- **Garde-fou qui dit « oui » (point 2) :** oui, pour une commande exacte écrite par l'utilisateur, jamais pour publier, jamais dans une exécution lancée par un Bot.
- **GitWand ne répond plus (point 3) :** l'agent d'une tâche protégée est bloqué.
- **Nom et e-mail dans la configuration git du dépôt (point 10) :** oui, sur un clic explicite.
- **Pause (point 11) :** interrompre le tour en cours, l'agent reste ouvert.
- **Déjà réglés avant cette date :** point 5 (décidé le 22/12, livré), point 4 (la confirmation nomme les fichiers ignorés), et les deux réponses fausses du serveur MCP citées au point 9.
- **Sans objet tant que leur spec est reportée :** points 1, 6, 7, 8, 12, 13, 14. Pour le reste, la recommandation s'applique.

## À trancher avant de commencer

Classées par conséquence : sécurité d'abord, puis ce qui structure le chantier, puis ce qui ne se défait pas.

1. **Qui peut lancer un Bot en commentant une PR ?** Le texte disait « les personnes qui ont l'accès en écriture », mais la règle testait le lien du compte avec le dépôt tel que GitHub le donne (propriétaire, membre de l'organisation, collaborateur). Un membre de l'organisation ou un collaborateur en lecture seule passe donc.
   Reco (relecture) : vérifier le droit réel de chaque nouvel auteur (un appel par personne), si l'essai montre que c'est lisible avec vos droits ; sinon garder la règle actuelle et écrire dans la fenêtre d'activation exactement qui peut déclencher. Reco de l'auteur : la règle actuelle.
   Sinon : propriétaire seul, plus des comptes que vous nommez. (`bots-review-comments` M2)
2. **Un garde-fou peut-il répondre « oui » à votre place ?** Reco : oui, mais seulement pour une commande exacte que vous avez écrite, par tâche, jamais pour une commande qui publie, et jamais dans une exécution lancée par un Bot (ajout de la relecture). Sinon : les garde-fous ne font que refuser. (`task-guardrails` M1)
3. **Si GitWand ne répond plus, l'agent d'une tâche protégée est-il bloqué ou laissé libre ?** Reco : bloqué (l'outil est refusé tant que l'app ne répond pas). Sinon : un plantage de GitWand ne gêne pas l'agent, mais chaque règle ne vaut que si l'app tourne, et l'écran doit le dire. (`task-guardrails` M6)
4. **Fichiers ignorés perdus à la suppression d'un worktree** (vérifié dans le code, vrai aussi en 3.x). La sauvegarde prise avant suppression contient les fichiers modifiés et non suivis, pas les fichiers ignorés (`.env` local, base de données, notes) : ils partent avec le dossier et « Restaurer » ne les ramène pas. Reco : le dire avec leur nombre avant de supprimer, et ne jamais cocher d'office un tel worktree dans un nettoyage par lot. Sinon : les inclure dans la sauvegarde (peut peser des Go avec `node_modules`), ou ne rien dire. (`worktrees-view-cleanup` 7, ajout de la relecture)
5. **Quels dossiers l'app a-t-elle le droit de toucher ?** Aujourd'hui tout dossier qu'un script de la page lui nomme. Proposé : seulement ceux que vous avez choisis dans une fenêtre système. Trois choix liés :
   - onglets existants au premier lancement de la 4.0 : reco, une seule fenêtre système qui les liste ; sinon chaque onglet est à rouvrir à la main ;
   - un dépôt à la racine du dossier personnel (dotfiles) : reco, accepté après une seconde question, lecture et écriture limitées aux fichiers suivis par git ; sinon le refuser, ou l'accepter sans limite ;
   - jusqu'où en 4.0 : reco, les commandes qui écrivent ou lancent un programme maintenant, les ~270 autres ensuite ; sinon tout en 4.0, en repassant deux fois sur les mêmes fichiers.
   Limite à accepter dans tous les cas : un script dans la page peut toujours atteindre le terminal. (`ipc-scoping-removals` 1, 2, 3, 4)
6. **`.gitwandrc` : d'où le lit-on, et combien de questions de confiance ?** Reco : le lire dans la branche de base commitée plutôt que dans la copie de travail du dépôt principal (un agent ne peut plus le modifier sans commit), avec un bouton « utiliser ma copie de travail » ; une seule fenêtre de confiance et un seul stockage pour tout ce que le fichier peut lancer (hooks, services, agents). La relecture a gardé une empreinte séparée pour les agents, pour qu'une retouche d'un hook ne redemande pas la confiance des agents. Sinon : lecture inchangée ; ou une confiance par événement, avec une migration et des cases à cocher. (`task-environment` 1, 4 ; `agent-catalogue` 2)
7. **Un dépôt peut-il déclarer ses propres agents, et que peuvent-ils changer ?** Reco : oui, en dernier, derrière la fenêtre de confiance, commande et variables comprises (dont l'adresse d'un proxy). Sinon : seulement des arguments du programme officiel, ou pas d'agents de dépôt du tout. (`agent-catalogue` 2, 3)
8. **`dev:web` branché sur le vrai backend Rust, domaine par domaine, jusqu'à supprimer le serveur Node.** Reco : oui. Sinon le double reste, avec ses 96 commandes de forges non testables au navigateur. Conséquence à choisir avec : pour qui n'a pas Rust, télécharger un binaire construit par la CI (choix de chaîne d'approvisionnement), ou exiger Rust. (`internals-rebuild` 1, 2)
9. **Supprimer l'option `explainOnly` du moteur, avec une erreur si on la passe encore** (changement cassant de l'API publique). Reco : oui. Sinon : lui donner un autre sens. À part, sans attendre la 4.0 : le serveur MCP l'utilise encore et renvoie deux réponses fausses (voir 2026-12-22-v4-specs-order.md). (`ipc-scoping-removals` 6)
10. **GitWand peut-il écrire le nom et l'e-mail dans la configuration git du dépôt, sur un clic ?** C'est le seul moyen pour que les commits d'un agent en terminal portent l'identité du projet. Reco : oui, comme remède explicite seulement. Sinon : on ne peut que signaler ces commits et proposer de les réécrire avant le push (reco : le proposer, auteur conservé, refusé une fois poussé). (`commit-identity` M3, M4)
11. **Que veut dire « pause » ?** Reco : interrompre le tour en cours (la touche de l'agent), l'agent reste ouvert. Sinon : une vraie suspension, qui casse le tour et n'existe pas sous Windows ; ou pas de pause. Lié : pas de sessions qui survivent à la fermeture de l'app pour l'instant, et après un redémarrage rien ne repart sans clic. (`session-control` 1, 6, 7)
12. **ACP.** Reco : aucun agent piloté par ACP dans le terminal ; ACP seulement plus tard pour les exécutions en arrière-plan, Antigravity d'abord. Sinon : il faut une vue de conversation dessinée par GitWand, à l'encontre de « le terminal d'abord ». (`agent-catalogue` 1)
13. **Un seul système de boutons en modifiant les composants partagés avec l'interface classique.** Reco : oui, et les pixels du classique peuvent bouger par écarts déclarés et listés. Sinon : le classique ne bouge pas, et l'essentiel des 73 styles locaux reste jusqu'à son retrait. (`button-system` 1, 5)
14. **Revue de la carte de l'app** : les 149 « destins » de composants sont tous non relus, et deux nouveaux domaines sont proposés (tâches, agents). Une seule séance sert deux specs ; sans elle, les garde-fous d'imports et de poids ne portent que sur le code classique. (`internals-rebuild` 6 ; `button-system` 7)

## Recommandation applicable par défaut

Une ligne chacune ; sans réponse de votre part, c'est la recommandation qui s'applique.

- Apps de review (Copilot, CodeRabbit) : ne déclenchent pas un Bot, sauf nommées à l'activation. Sinon jamais, ou toutes. (`bots-review-comments` M1)
- Commentaires de conversation d'une PR : ne déclenchent pas. Seules vos PR comptent. Rien ne part à l'activation ; ce qui est arrivé app fermée part au lancement ; une review pendant qu'une exécution est ouverte est ignorée avec un bouton. (`bots-review-comments` M3–M7)
- Push dans un onglet d'agent : inchangé par défaut, blocage à un clic. Sinon bloqué d'office pour tous les agents. (`task-guardrails` M2)
- « Peut pousser sa branche mais pas `main` » : non construit, le push est tout ou rien. (`task-guardrails` M3)
- Un modèle personnel de garde-fous pour les nouvelles tâches, sans règle « oui ». Pas de fichier de garde-fous dans le dépôt. (`task-guardrails` M4, M5)
- Codex : ne jamais passer son option qui contourne la confiance des hooks. Commit bloqué : refuser et signaler. (`task-guardrails` M7, M8)
- Avant un push fait par l'app, le hook du dépôt bloque sans bouton « pousser quand même », et ne concerne ni l'interface classique ni le push d'un agent. (`task-environment` 2, 3)
- Tâche depuis une issue : commentaires HTML cachés retirés et comptés ; auteur extérieur signalé, pas refusé. (`task-environment` 5, 6)
- Ports : plage réglée dans l'app, pas par le dépôt ; ports et variables GitWand transmis aux terminaux et aux exécutions de la tâche. (`task-environment` 7, 8)
- Stop sans confirmation quand la conversation peut être reprise. « Conversation la plus récente du dossier » pour Codex et Antigravity, dit tel quel. (`session-control` 2, 3)
- Agent silencieux : une durée affichée après 5 min, jamais de notification. Actions dans le menu « … » de la ligne, pas d'icône. (`session-control` 4, 5)
- Secrets d'un agent personnalisé dans le trousseau du système. Pas de liste de modèles pour l'instant. (`agent-catalogue` 4, 5)
- Agents non installés listés avec un lien. Un nom d'agent inconnu est refusé au lieu d'ouvrir un shell. (`agent-catalogue` 6, 7)
- « Écrit par l'agent » seulement si le fichier est octet pour octet ce qu'il a écrit ; sinon « modifié par ». Rien après un redémarrage. (`session-attribution` 1, 2, 3)
- Pourcentage de contexte : pas maintenant (il faudrait ouvrir le fichier de la conversation). Changements faits par une commande shell : non attribués. (`session-attribution` 4, 5)
- Fil d'activité dans l'interface classique : abandonné. Ordre : modèle, puis attribution, puis clic sur notification. (`session-attribution` 6, 7)
- Barre latérale : construire la lecture des PR par branche. Sinon s'arrêter à la première tranche, avec ses trous. (`sidebar-pr-ci` 1)
- Puce de PR : CI seulement, le reste en infobulle ; elle disparaît un tour si la lecture échoue ; pas de clic séparé, une entrée de menu ; 60 s pour tous ; Intégration garde sa propre lecture. (`sidebar-pr-ci` 2–6)
- Vue des worktrees dans le volet de droite, pas au centre. (`worktrees-view-cleanup` 1)
- Lot : worktrees modifiés ou non poussés seulement si cochés à la main, branche toujours gardée ; ceux que GitWand n'a pas créés, jamais. (`worktrees-view-cleanup` 2, 3)
- Inactif = 14 jours, simple filtre, aucune suggestion. Corriger la détection d'agent du panneau classique. Pas de cache de la liste. (`worktrees-view-cleanup` 4, 5, 6)
- Tags annotés et stash portent aussi l'identité du projet. Découper un commit garde l'auteur d'origine. L'ordre de priorité de git n'est pas forcé, l'identité réelle est affichée. (`commit-identity` M1, M2, M5)
- Fin de ligne seule modifiée : signalée. Diff illisible en entier : dit, sans indexation partielle. Diffs de fusion en lecture seule. Patch construit côté interface. (`diff-parser` M1–M4)
- Forges : une couche commune ajoutée pour ce que le workspace appelle, sans réécrire les 161 commandes. Commandes existantes non renommées. (`internals-rebuild` 3, 4)
- Délais sur les appels git : 30 s en lecture, 120 s en écriture, aucun sur le réseau tant que non mesuré. (`internals-rebuild` 5)
- `launchpadScopePaths` absent du panneau des réglages : voulu ou oubli ? Le démarrage classique charge un morceau de plus pour alléger celui du workspace. (`internals-rebuild` 7, 8)
- Choix d'exécutables par l'interface (git, éditeur, shell) : après la 4.0. Vider l'historique ne retire pas l'accès, seul « Oublier » le fait. (`ipc-scoping-removals` 5, 8)
- Permission « ouvrir un lien » du plugin shell : à retirer seulement si l'essai montre que les liens s'ouvrent encore. (`ipc-scoping-removals` 7)
- Renommer `ws-btn--*` en `btn--*` à la fin. Dialogues du workspace au style du workspace. Désactivé par la couleur, pas l'opacité. Captures jointes à la note de merge, pas commitées. (`button-system` 2, 3, 4, 6)
