import type { WorkspaceKey } from "./en";

const dict: Record<WorkspaceKey, string> = {
  title: "工作区",
  "preview.title": "预览",
  "preview.workspace": "启动时进入工作区",
  "preview.workspaceHint": "GitWand 4 的任务侧边栏和会话模式。更改此项会重新加载窗口。",
  "preview.sessionsWarningOne": "将关闭 1 个终端会话。",
  "preview.sessionsWarningOther": "将关闭 {0} 个终端会话。",
  "preview.reload": "关闭并重新加载",
  "task.listEmpty": "未列出任何工作树",
  tasks: "任务",
  modes: "模式",
  modeSession: "会话",
  newTask: "新建任务",
  closeRepo: "关闭仓库",
  closeRepoConfirm: "关闭 {0}？",
  openRepo: "打开仓库",
  settings: "设置",
  backToClassic: "返回经典界面",
  backToClassicConfirm: "返回经典界面？",
  launcherTitle: "此任务中没有正在运行的会话",
  launcherHint: "会话在 {0} 中启动",
  launchShell: "启动 Shell",
  liveOne: "1 个活动会话",
  liveOther: "{0} 个活动会话",
  unread: "有新输出",
  resizeSidebar: "调整侧边栏宽度",
  crashed: "工作区预览无法启动。",
};

export default dict;
