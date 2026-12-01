import type { WorkspaceKey } from "./en";

const dict: Record<WorkspaceKey, string> = {
  title: "Espacio de trabajo",
  "preview.title": "Vista previa",
  "preview.workspace": "Iniciar en el espacio de trabajo",
  "preview.workspaceHint": "La barra lateral de tareas y el modo Sesión de GitWand 4. Cambiar esta opción recarga la ventana.",
  "preview.sessionsWarningOne": "Se cerrará 1 sesión de terminal.",
  "preview.sessionsWarningOther": "Se cerrarán {0} sesiones de terminal.",
  "preview.reload": "Cerrarlas y recargar",
  "task.listEmpty": "Ningún worktree listado",
  tasks: "Tareas",
  modes: "Modos",
  modeSession: "Sesión",
  newTask: "Nueva tarea",
  closeRepo: "Cerrar repositorio",
  closeRepoConfirm: "¿Cerrar {0}?",
  openRepo: "Abrir repositorio",
  settings: "Ajustes",
  backToClassic: "Volver a la interfaz clásica",
  backToClassicConfirm: "¿Volver a la interfaz clásica?",
  launcherTitle: "Nada se está ejecutando en esta tarea",
  launcherHint: "Las sesiones se inician en {0}",
  launchShell: "Iniciar un shell",
  liveOne: "1 sesión activa",
  liveOther: "{0} sesiones activas",
  unread: "Nueva salida",
  resizeSidebar: "Cambiar el tamaño de la barra lateral",
  crashed: "No se pudo iniciar la vista previa del espacio de trabajo.",
};

export default dict;
