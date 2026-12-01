import type { WorkspaceKey } from "./en";

const dict: Record<WorkspaceKey, string> = {
  title: "Espace de travail",
  "preview.title": "Aperçu",
  "preview.workspace": "Démarrer dans l'espace de travail",
  "preview.workspaceHint": "La barre latérale des tâches et le mode Session de GitWand 4. Modifier ce réglage recharge la fenêtre.",
  "preview.sessionsWarningOne": "1 session de terminal sera fermée.",
  "preview.sessionsWarningOther": "{0} sessions de terminal seront fermées.",
  "preview.reload": "Les fermer et recharger",
  "task.listEmpty": "Aucun worktree listé",
  tasks: "Tâches",
  modes: "Modes",
  modeSession: "Session",
  newTask: "Nouvelle tâche",
  closeRepo: "Fermer le dépôt",
  closeRepoConfirm: "Fermer {0} ?",
  openRepo: "Ouvrir un dépôt",
  settings: "Réglages",
  backToClassic: "Revenir à l'interface classique",
  backToClassicConfirm: "Revenir à l'interface classique ?",
  launcherTitle: "Rien ne tourne dans cette tâche",
  launcherHint: "Les sessions démarrent dans {0}",
  launchShell: "Lancer un shell",
  liveOne: "1 session active",
  liveOther: "{0} sessions actives",
  unread: "Nouvelle sortie",
  resizeSidebar: "Redimensionner la barre latérale",
  crashed: "L'aperçu de l'espace de travail n'a pas pu démarrer.",
};

export default dict;
