import type { WorkspaceKey } from "./en";

const dict: Record<WorkspaceKey, string> = {
  title: "Espaço de trabalho",
  "preview.title": "Prévia",
  "preview.workspace": "Iniciar no espaço de trabalho",
  "preview.workspaceHint": "A barra lateral de tarefas e o modo Sessão do GitWand 4. Alterar esta opção recarrega a janela.",
  "preview.sessionsWarningOne": "1 sessão de terminal será fechada.",
  "preview.sessionsWarningOther": "{0} sessões de terminal serão fechadas.",
  "preview.reload": "Fechar e recarregar",
  "task.listEmpty": "Nenhum worktree listado",
  tasks: "Tarefas",
  modes: "Modos",
  modeSession: "Sessão",
  newTask: "Nova tarefa",
  closeRepo: "Fechar repositório",
  closeRepoConfirm: "Fechar {0}?",
  openRepo: "Abrir repositório",
  settings: "Configurações",
  backToClassic: "Voltar à interface clássica",
  backToClassicConfirm: "Voltar à interface clássica?",
  launcherTitle: "Nada está em execução nesta tarefa",
  launcherHint: "As sessões começam em {0}",
  launchShell: "Iniciar um shell",
  liveOne: "1 sessão ativa",
  liveOther: "{0} sessões ativas",
  unread: "Nova saída",
  resizeSidebar: "Redimensionar a barra lateral",
  crashed: "Não foi possível iniciar a prévia do espaço de trabalho.",
};

export default dict;
