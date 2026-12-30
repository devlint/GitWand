/** The home page's text. English is the reference: the other languages are typed on it. */
const en = {
  h1: ['One repository.', 'Several agents.', 'A branch each.'],
  h2: 'GitWand 4: the sketch is now the app.',
  sub: 'A native Git client where each task has its own folder and its own branch. Agents work side by side, you see what will collide before it does, and the conflicts that were never decisions settle themselves.',
  cta: 'Download GitWand',
  guide: 'How the Workspace works',
  meta: 'Free, MIT, no account. macOS, Linux and Windows.',
  figAlt: 'The GitWand 4 Workspace, half line sketch, half real screenshot: tasks on the left, the changes of the selected task in the middle, the tools on the right.',
  figRange: 'From the sketch to the app',
  figSketch: 'The sketch',
  figApp: 'The app',
  noteCollide: 'Will collide with another task',
  noteFiles: 'What the task changed',
  noteTools: 'Every tool, beside it',

  pathTitle: 'A task, from the first prompt to the merge',
  pathSub: 'It leaves main, goes through three places, and comes back.',
  stops: [
    { name: 'Session', title: 'Start an agent, or just a shell', text: 'Claude Code, Codex, OpenCode, Vibe or Antigravity, in the task’s own folder. The sidebar says who works, who waits for your answer and who is done.', alt: 'A task with nothing running yet: a shell, five agents, a background run or an Action.' },
    { name: 'Files', title: 'See what it changed, and commit it', text: 'Everything since the task left its target, with the diff, the editor and the commit. The panel says under which name the commit will be made.', alt: 'The Files mode: the list of changed files, and the diff of session.ts.' },
    { name: 'Integration', title: 'Bring it home', text: 'Update from the target, push, open the pull request, follow its checks, merge. One step at a time, and each says what it is waiting for.', alt: 'The Integration mode: update, push and pull request, checks and merge.' },
  ],

  hitTitle: 'Two tasks are about to collide. You know it now.',
  hitText: 'GitWand simulates the merges in memory: each task with its target, and the tasks of a repository two by two. The number on a row counts the files that will need your decision, while there is still time to change the order.',
  hitNote: 'It reads committed work only, and changes nothing in your files.',
  hitDecide: '1 passage to decide',
  hitAlt: 'Two branches leave main, fix-login and rate-limits. Both change session.ts, and their paths meet there.',

  engTitle: 'What a machine may settle, and what only you may decide',
  engText: 'Most conflicts are not disagreements: the same edit twice, a change on one side only, lines in another order. Eight deterministic patterns settle those, each with a score and a trace you can read. The others stay open, for you.',
  engFact: 'On the public projects we replay, the engine settles from 23% (express) to 76% (vue) of the conflicted passages. It depends on the code, so we publish both.',
  engFactLink: 'The benchmark, and how to run it',
  engCta: 'How the engine works',
  engDone: 'Settled',
  engOpen: 'Yours to decide',
  engRules: ['only one side changed it', 'the same edit on both sides', 'two different answers'],

  ownTitle: 'Agents work. You decide.',
  own: [
    ['Allow, or deny', 'When Claude Code asks permission, GitWand shows the exact command. Allow it once, or deny it with a reason.'],
    ['Draw a line', 'Refuse a task’s agents git push, git commit, or both. It is a protection, not a guarantee: while an agent is open, GitWand lists the commits that got past it.'],
    ['Go back', 'With the Time Machine on, GitWand keeps restore points around an agent’s work. The task goes back to the one you pick.'],
    ['Let it work', 'Start a run in the background, save it as an Action, or let a Bot start it when the CI fails on a GitHub pull request.'],
  ],

  twoTitle: 'The GitWand you know is still here',
  twoText: 'The classic interface keeps its tabs, its Git Tree, its pull requests and its merge editor. You choose which one opens, and a switch takes you to the other, with the same repositories and the same settings.',
  twoLink: 'The classic interface, in detail',
  twoAlt: 'The classic interface, on the same commit of fix-login.',

  elseTitle: 'The same engine, where you already work',
  else: [
    ['Terminal', 'Settle a merge, or predict one, from a script or the CI.'],
    ['VS Code', 'The engine in the editor, with its reasons beside each conflict.'],
    ['AI agents', 'An MCP server: your agent gets the engine, and the trace of what it left open.'],
  ],
  copy: 'Copy',
  copied: 'Copied',

  cmpTitle: 'Against the other clients',
  cmpLink: 'The full comparison',
  cmpRows: ['Settles conflicts by rules, not by AI', 'Free and open source', 'Native, no Electron', 'MCP server for agents'],
  cmpAi: 'with AI',

  dlTitle: 'Get GitWand',
  dlMac: 'Apple Silicon and Intel',
  dlAll: 'All the files, and the package managers',

  faqTitle: 'Questions',
  faq: [
    ['Is GitWand really free?', 'Yes. It is open source under the MIT license: you can use it, change it and share it. There is no account, and no paid version.'],
    ['Do I need AI agents to use it?', 'No. A task is a folder and a branch, and you can be the one working in it. The classic interface is there too, and every AI feature is off until you set it up.'],
    ['I come from GitWand 3. What changes?', 'The first start of version 4 shows both interfaces and asks which one should open. The classic one is the interface you know. It also asks once which of your repositories to keep.'],
    ['Does my code leave my machine?', 'Not by itself. GitWand works locally, and the engine uses no model. If you connect an AI provider or an agent, that one receives what you send it. GitWand also sends anonymous launch statistics (version, system, language, interface), with no repository data, and one switch in Settings turns them off.'],
    ['Does it work with my Git host?', 'It works with any Git repository. Pull requests are supported on GitHub, GitLab, Bitbucket, Azure DevOps, Gitea and Forgejo.'],
    ['How do I install the MCP server?', 'With Claude Code: claude mcp add gitwand -- npx -y @gitwand/mcp. The guide covers Claude Desktop, Cursor, Windsurf and the others.'],
  ] as [string, string][],

  blog: 'From the blog',
  people: 'Made by',
  peopleYou: 'and you? Open your first pull request',
  sponsor: 'GitWand is free, and maintained by one person with contributors. Sponsoring buys the time it takes.',
  sponsorCta: 'Sponsor the work',
}
export type HomeStrings = typeof en

const fr: HomeStrings = {
  h1: ['Un dépôt.', 'Plusieurs agents.', 'Chacun sa branche.'],
  h2: 'GitWand 4 : le croquis est devenu l’app.',
  sub: 'Un client Git natif où chaque tâche a son dossier et sa branche. Les agents travaillent côte à côte, vous voyez ce qui va se heurter avant que ça arrive, et les conflits qui n’étaient pas des décisions se règlent seuls.',
  cta: 'Télécharger GitWand',
  guide: 'Comment marche le Workspace',
  meta: 'Gratuit, MIT, sans compte. macOS, Linux et Windows.',
  figAlt: 'Le Workspace de GitWand 4, moitié croquis, moitié capture réelle : les tâches à gauche, les changements de la tâche choisie au centre, les outils à droite.',
  figRange: 'Du croquis à l’app',
  figSketch: 'Le croquis',
  figApp: 'L’app',
  noteCollide: 'Va se heurter à une autre tâche',
  noteFiles: 'Ce que la tâche a changé',
  noteTools: 'Tous les outils, à côté',

  pathTitle: 'Une tâche, de la première consigne à la fusion',
  pathSub: 'Elle part de main, passe par trois endroits, et revient.',
  stops: [
    { name: 'Session', title: 'Lancez un agent, ou juste un terminal', text: 'Claude Code, Codex, OpenCode, Vibe ou Antigravity, dans le dossier de la tâche. La barre latérale dit qui travaille, qui attend votre réponse et qui a fini.', alt: 'Une tâche où rien ne tourne encore : un terminal, cinq agents, une exécution en arrière-plan ou une Action.' },
    { name: 'Fichiers', title: 'Voyez ce qui a changé, et commitez', text: 'Tout ce qui a bougé depuis que la tâche a quitté sa cible, avec le diff, l’éditeur et le commit. Le panneau dit sous quel nom le commit sera fait.', alt: 'Le mode Fichiers : la liste des fichiers changés et le diff de session.ts.' },
    { name: 'Intégration', title: 'Ramenez-la à la maison', text: 'Mettre à jour depuis la cible, pousser, ouvrir la pull request, suivre ses contrôles, fusionner. Une étape à la fois, et chacune dit ce qu’elle attend.', alt: 'Le mode Intégration : mise à jour, push et pull request, contrôles et fusion.' },
  ],

  hitTitle: 'Deux tâches vont se heurter. Vous le savez déjà.',
  hitText: 'GitWand simule les fusions en mémoire : chaque tâche avec sa cible, et les tâches d’un dépôt deux à deux. Le nombre sur une ligne compte les fichiers qui demanderont votre décision, tant qu’il est encore temps de changer l’ordre.',
  hitNote: 'Seul le travail commité est lu, et rien ne change dans vos fichiers.',
  hitDecide: '1 passage à trancher',
  hitAlt: 'Deux branches partent de main, fix-login et rate-limits. Toutes deux changent session.ts, et leurs chemins s’y croisent.',

  engTitle: 'Ce qu’une machine peut régler, et ce que vous seul pouvez trancher',
  engText: 'La plupart des conflits ne sont pas des désaccords : la même modification deux fois, un changement d’un seul côté, des lignes dans un autre ordre. Huit règles déterministes s’en chargent, chacune avec un score et une trace lisible. Les autres restent ouverts, pour vous.',
  engFact: 'Sur les projets publics que nous rejouons, le moteur règle de 23 % (express) à 76 % (vue) des passages en conflit. Tout dépend du code, donc nous publions les deux.',
  engFactLink: 'Le banc d’essai, et comment le lancer',
  engCta: 'Comment marche le moteur',
  engDone: 'Réglé',
  engOpen: 'À vous de trancher',
  engRules: ['un seul côté l’a changé', 'la même modification des deux côtés', 'deux réponses différentes'],

  ownTitle: 'Les agents travaillent. Vous décidez.',
  own: [
    ['Autoriser, ou refuser', 'Quand Claude Code demande une permission, GitWand montre la commande exacte. Autorisez-la une fois, ou refusez-la en disant pourquoi.'],
    ['Tracer une limite', 'Refusez aux agents d’une tâche git push, git commit, ou les deux. C’est une protection, pas une garantie : tant qu’un agent est ouvert, GitWand liste les commits passés à travers.'],
    ['Revenir en arrière', 'Avec la Time Machine, GitWand garde des points de restauration autour du travail d’un agent. La tâche revient à celui que vous choisissez.'],
    ['Laisser faire', 'Lancez une exécution en arrière-plan, gardez-la comme Action, ou laissez un Bot la démarrer quand la CI échoue sur une pull request GitHub.'],
  ],

  twoTitle: 'Le GitWand que vous connaissez est toujours là',
  twoText: 'L’interface classique garde ses onglets, son arbre Git, ses pull requests et son éditeur de fusion. Vous choisissez celle qui s’ouvre, et un sélecteur mène à l’autre, avec les mêmes dépôts et les mêmes réglages.',
  twoLink: 'L’interface classique en détail',
  twoAlt: 'L’interface classique, sur le même commit de fix-login.',

  elseTitle: 'Le même moteur, là où vous travaillez déjà',
  else: [
    ['Terminal', 'Régler une fusion, ou la prévoir, depuis un script ou la CI.'],
    ['VS Code', 'Le moteur dans l’éditeur, avec ses raisons à côté de chaque conflit.'],
    ['Agents IA', 'Un serveur MCP : votre agent dispose du moteur, et de la trace de ce qu’il a laissé ouvert.'],
  ],
  copy: 'Copier',
  copied: 'Copié',

  cmpTitle: 'Face aux autres clients',
  cmpLink: 'Le comparatif complet',
  cmpRows: ['Règle les conflits par des règles, pas par l’IA', 'Gratuit et open source', 'Natif, sans Electron', 'Serveur MCP pour les agents'],
  cmpAi: 'avec l’IA',

  dlTitle: 'Installer GitWand',
  dlMac: 'Apple Silicon et Intel',
  dlAll: 'Tous les fichiers, et les gestionnaires de paquets',

  faqTitle: 'Questions',
  faq: [
    ['GitWand est-il vraiment gratuit ?', 'Oui. Il est open source sous licence MIT : vous pouvez l’utiliser, le modifier et le partager. Il n’y a ni compte, ni version payante.'],
    ['Faut-il des agents IA pour s’en servir ?', 'Non. Une tâche est un dossier et une branche, et c’est vous qui pouvez y travailler. L’interface classique est là aussi, et chaque fonction IA reste éteinte tant que vous ne l’avez pas réglée.'],
    ['Je viens de GitWand 3. Qu’est-ce qui change ?', 'Le premier démarrage de la version 4 montre les deux interfaces et demande laquelle ouvrir. La classique est celle que vous connaissez. GitWand demande aussi, une fois, lesquels de vos dépôts garder.'],
    ['Mon code quitte-t-il ma machine ?', 'Pas de lui-même. GitWand travaille en local, et le moteur n’utilise aucun modèle. Si vous branchez un fournisseur IA ou un agent, il reçoit ce que vous lui envoyez. GitWand envoie aussi des statistiques de lancement anonymes (version, système, langue, interface), sans aucune donnée de dépôt, qu’un réglage coupe.'],
    ['Fonctionne-t-il avec mon hébergeur Git ?', 'Il fonctionne avec tout dépôt Git. Les pull requests sont prises en charge sur GitHub, GitLab, Bitbucket, Azure DevOps, Gitea et Forgejo.'],
    ['Comment installer le serveur MCP ?', 'Avec Claude Code : claude mcp add gitwand -- npx -y @gitwand/mcp. Le guide couvre Claude Desktop, Cursor, Windsurf et les autres.'],
  ],

  blog: 'Sur le blog',
  people: 'Fait par',
  peopleYou: 'et vous ? Ouvrez votre première pull request',
  sponsor: 'GitWand est gratuit, et maintenu par une personne avec des contributeurs. Un sponsoring finance le temps que ça prend.',
  sponsorCta: 'Soutenir le travail',
}

const es: HomeStrings = {
  h1: ['Un repositorio.', 'Varios agentes.', 'Cada uno en su rama.'],
  h2: 'GitWand 4: el boceto ya es la app.',
  sub: 'Un cliente Git nativo donde cada tarea tiene su carpeta y su rama. Los agentes trabajan a la vez, ves lo que va a chocar antes de que ocurra, y los conflictos que nunca fueron decisiones se resuelven solos.',
  cta: 'Descargar GitWand',
  guide: 'Cómo funciona el Workspace',
  meta: 'Gratis, MIT, sin cuenta. macOS, Linux y Windows.',
  figAlt: 'El Workspace de GitWand 4, mitad boceto, mitad captura real: las tareas a la izquierda, los cambios de la tarea elegida en el centro, las herramientas a la derecha.',
  figRange: 'Del boceto a la app',
  figSketch: 'El boceto',
  figApp: 'La app',
  noteCollide: 'Va a chocar con otra tarea',
  noteFiles: 'Lo que cambió la tarea',
  noteTools: 'Todas las herramientas, al lado',

  pathTitle: 'Una tarea, de la primera instrucción a la fusión',
  pathSub: 'Sale de main, pasa por tres lugares y vuelve.',
  stops: [
    { name: 'Sesión', title: 'Inicia un agente, o solo una terminal', text: 'Claude Code, Codex, OpenCode, Vibe o Antigravity, en la carpeta de la tarea. La barra lateral dice quién trabaja, quién espera tu respuesta y quién ha terminado.', alt: 'Una tarea sin nada en marcha: una terminal, cinco agentes, una ejecución en segundo plano o una Acción.' },
    { name: 'Archivos', title: 'Mira qué cambió, y haz el commit', text: 'Todo lo que cambió desde que la tarea dejó su destino, con el diff, el editor y el commit. El panel dice con qué nombre se hará.', alt: 'El modo Archivos: la lista de archivos cambiados y el diff de session.ts.' },
    { name: 'Integración', title: 'Llévala a casa', text: 'Actualizar desde el destino, hacer push, abrir la pull request, seguir sus comprobaciones, fusionar. Un paso cada vez, y cada uno dice qué espera.', alt: 'El modo Integración: actualización, push y pull request, comprobaciones y fusión.' },
  ],

  hitTitle: 'Dos tareas van a chocar. Ya lo sabes.',
  hitText: 'GitWand simula las fusiones en memoria: cada tarea con su destino, y las tareas de un repositorio de dos en dos. El número de una fila cuenta los archivos que pedirán tu decisión, cuando aún hay tiempo de cambiar el orden.',
  hitNote: 'Solo lee el trabajo con commit, y no cambia nada en tus archivos.',
  hitDecide: '1 pasaje por decidir',
  hitAlt: 'Dos ramas salen de main, fix-login y rate-limits. Ambas cambian session.ts, y sus caminos se cruzan ahí.',

  engTitle: 'Lo que una máquina puede resolver, y lo que solo tú puedes decidir',
  engText: 'La mayoría de los conflictos no son desacuerdos: la misma edición dos veces, un cambio en un solo lado, líneas en otro orden. Ocho reglas deterministas los resuelven, cada una con una puntuación y un rastro que puedes leer. Los demás quedan abiertos, para ti.',
  engFact: 'En los proyectos públicos que reproducimos, el motor resuelve del 23 % (express) al 76 % (vue) de los pasajes en conflicto. Depende del código, así que publicamos ambos.',
  engFactLink: 'El benchmark, y cómo ejecutarlo',
  engCta: 'Cómo funciona el motor',
  engDone: 'Resuelto',
  engOpen: 'Te toca decidir',
  engRules: ['solo un lado lo cambió', 'la misma edición en ambos lados', 'dos respuestas distintas'],

  ownTitle: 'Los agentes trabajan. Tú decides.',
  own: [
    ['Permitir, o denegar', 'Cuando Claude Code pide permiso, GitWand muestra el comando exacto. Permítelo una vez, o deniégalo con un motivo.'],
    ['Marcar un límite', 'Niega a los agentes de una tarea git push, git commit, o ambos. Es una protección, no una garantía: mientras un agente está abierto, GitWand lista los commits que la esquivaron.'],
    ['Volver atrás', 'Con la Time Machine activada, GitWand guarda puntos de restauración en torno al trabajo de un agente. La tarea vuelve al que elijas.'],
    ['Dejar trabajar', 'Lanza una ejecución en segundo plano, guárdala como Acción, o deja que un Bot la inicie cuando la CI falla en una pull request de GitHub.'],
  ],

  twoTitle: 'El GitWand que conoces sigue aquí',
  twoText: 'La interfaz clásica conserva sus pestañas, su árbol Git, sus pull requests y su editor de fusión. Eliges cuál se abre, y un selector te lleva a la otra, con los mismos repositorios y los mismos ajustes.',
  twoLink: 'La interfaz clásica, en detalle',
  twoAlt: 'La interfaz clásica, en el mismo commit de fix-login.',

  elseTitle: 'El mismo motor, donde ya trabajas',
  else: [
    ['Terminal', 'Resolver una fusión, o preverla, desde un script o la CI.'],
    ['VS Code', 'El motor en el editor, con sus razones junto a cada conflicto.'],
    ['Agentes de IA', 'Un servidor MCP: tu agente dispone del motor, y del rastro de lo que dejó abierto.'],
  ],
  copy: 'Copiar',
  copied: 'Copiado',

  cmpTitle: 'Frente a los otros clientes',
  cmpLink: 'La comparación completa',
  cmpRows: ['Resuelve conflictos con reglas, no con IA', 'Gratis y de código abierto', 'Nativo, sin Electron', 'Servidor MCP para agentes'],
  cmpAi: 'con IA',

  dlTitle: 'Instalar GitWand',
  dlMac: 'Apple Silicon e Intel',
  dlAll: 'Todos los archivos, y los gestores de paquetes',

  faqTitle: 'Preguntas',
  faq: [
    ['¿GitWand es realmente gratis?', 'Sí. Es de código abierto bajo licencia MIT: puedes usarlo, modificarlo y compartirlo. No hay cuenta ni versión de pago.'],
    ['¿Necesito agentes de IA para usarlo?', 'No. Una tarea es una carpeta y una rama, y puedes ser tú quien trabaje en ella. La interfaz clásica también está, y cada función de IA queda apagada hasta que la configures.'],
    ['Vengo de GitWand 3. ¿Qué cambia?', 'El primer inicio de la versión 4 muestra las dos interfaces y pregunta cuál abrir. La clásica es la que conoces. También pregunta, una vez, qué repositorios conservar.'],
    ['¿Mi código sale de mi máquina?', 'No por sí solo. GitWand trabaja en local, y el motor no usa ningún modelo. Si conectas un proveedor de IA o un agente, este recibe lo que le envías. GitWand también envía estadísticas de inicio anónimas (versión, sistema, idioma, interfaz), sin datos de repositorios, y un ajuste las desactiva.'],
    ['¿Funciona con mi servidor Git?', 'Funciona con cualquier repositorio Git. Las pull requests se admiten en GitHub, GitLab, Bitbucket, Azure DevOps, Gitea y Forgejo.'],
    ['¿Cómo instalo el servidor MCP?', 'Con Claude Code: claude mcp add gitwand -- npx -y @gitwand/mcp. La guía cubre Claude Desktop, Cursor, Windsurf y los demás.'],
  ],

  blog: 'Del blog',
  people: 'Hecho por',
  peopleYou: '¿y tú? Abre tu primera pull request',
  sponsor: 'GitWand es gratis, y lo mantiene una persona con colaboradores. El patrocinio paga el tiempo que lleva.',
  sponsorCta: 'Patrocinar el trabajo',
}

const ptBR: HomeStrings = {
  h1: ['Um repositório.', 'Vários agentes.', 'Cada um em sua branch.'],
  h2: 'GitWand 4: o esboço agora é o app.',
  sub: 'Um cliente Git nativo em que cada tarefa tem sua pasta e sua branch. Os agentes trabalham lado a lado, você vê o que vai colidir antes que aconteça, e os conflitos que nunca foram decisões se resolvem sozinhos.',
  cta: 'Baixar o GitWand',
  guide: 'Como funciona o Workspace',
  meta: 'Grátis, MIT, sem conta. macOS, Linux e Windows.',
  figAlt: 'O Workspace do GitWand 4, metade esboço, metade captura real: as tarefas à esquerda, as mudanças da tarefa escolhida no centro, as ferramentas à direita.',
  figRange: 'Do esboço ao app',
  figSketch: 'O esboço',
  figApp: 'O app',
  noteCollide: 'Vai colidir com outra tarefa',
  noteFiles: 'O que a tarefa mudou',
  noteTools: 'Todas as ferramentas, ao lado',

  pathTitle: 'Uma tarefa, da primeira instrução ao merge',
  pathSub: 'Ela sai de main, passa por três lugares e volta.',
  stops: [
    { name: 'Sessão', title: 'Inicie um agente, ou só um terminal', text: 'Claude Code, Codex, OpenCode, Vibe ou Antigravity, na pasta da tarefa. A barra lateral diz quem trabalha, quem espera sua resposta e quem terminou.', alt: 'Uma tarefa sem nada em execução: um terminal, cinco agentes, uma execução em segundo plano ou uma Ação.' },
    { name: 'Arquivos', title: 'Veja o que mudou, e faça o commit', text: 'Tudo o que mudou desde que a tarefa deixou seu destino, com o diff, o editor e o commit. O painel diz com que nome ele será feito.', alt: 'O modo Arquivos: a lista de arquivos alterados e o diff de session.ts.' },
    { name: 'Integração', title: 'Traga-a para casa', text: 'Atualizar a partir do destino, fazer push, abrir o pull request, acompanhar as verificações, fazer o merge. Um passo de cada vez, e cada um diz o que espera.', alt: 'O modo Integração: atualização, push e pull request, verificações e merge.' },
  ],

  hitTitle: 'Duas tarefas vão colidir. Você já sabe.',
  hitText: 'O GitWand simula os merges em memória: cada tarefa com seu destino, e as tarefas de um repositório duas a duas. O número em uma linha conta os arquivos que vão pedir sua decisão, enquanto ainda dá tempo de mudar a ordem.',
  hitNote: 'Ele lê só o trabalho com commit, e não muda nada nos seus arquivos.',
  hitDecide: '1 trecho para decidir',
  hitAlt: 'Duas branches saem de main, fix-login e rate-limits. As duas mudam session.ts, e seus caminhos se cruzam ali.',

  engTitle: 'O que uma máquina pode resolver, e o que só você pode decidir',
  engText: 'A maioria dos conflitos não é desacordo: a mesma edição duas vezes, uma mudança de um lado só, linhas em outra ordem. Oito regras determinísticas resolvem esses, cada uma com uma pontuação e um rastro legível. Os outros ficam abertos, para você.',
  engFact: 'Nos projetos públicos que reproduzimos, o motor resolve de 23% (express) a 76% (vue) dos trechos em conflito. Depende do código, por isso publicamos os dois.',
  engFactLink: 'O benchmark, e como executá-lo',
  engCta: 'Como funciona o motor',
  engDone: 'Resolvido',
  engOpen: 'Você decide',
  engRules: ['só um lado mudou', 'a mesma edição dos dois lados', 'duas respostas diferentes'],

  ownTitle: 'Os agentes trabalham. Você decide.',
  own: [
    ['Permitir, ou negar', 'Quando o Claude Code pede permissão, o GitWand mostra o comando exato. Permita uma vez, ou negue com um motivo.'],
    ['Traçar um limite', 'Negue aos agentes de uma tarefa git push, git commit, ou os dois. É uma proteção, não uma garantia: enquanto um agente está aberto, o GitWand lista os commits que passaram por ela.'],
    ['Voltar atrás', 'Com a Time Machine ligada, o GitWand guarda pontos de restauração em torno do trabalho de um agente. A tarefa volta ao que você escolher.'],
    ['Deixar trabalhar', 'Inicie uma execução em segundo plano, salve-a como Ação, ou deixe um Bot iniciá-la quando a CI falha em um pull request do GitHub.'],
  ],

  twoTitle: 'O GitWand que você conhece continua aqui',
  twoText: 'A interface clássica mantém suas abas, sua árvore Git, seus pull requests e seu editor de merge. Você escolhe qual abre, e um seletor leva à outra, com os mesmos repositórios e as mesmas configurações.',
  twoLink: 'A interface clássica em detalhe',
  twoAlt: 'A interface clássica, no mesmo commit de fix-login.',

  elseTitle: 'O mesmo motor, onde você já trabalha',
  else: [
    ['Terminal', 'Resolver um merge, ou prevê-lo, a partir de um script ou da CI.'],
    ['VS Code', 'O motor no editor, com suas razões ao lado de cada conflito.'],
    ['Agentes de IA', 'Um servidor MCP: seu agente tem o motor, e o rastro do que ele deixou aberto.'],
  ],
  copy: 'Copiar',
  copied: 'Copiado',

  cmpTitle: 'Diante dos outros clientes',
  cmpLink: 'A comparação completa',
  cmpRows: ['Resolve conflitos por regras, não por IA', 'Grátis e de código aberto', 'Nativo, sem Electron', 'Servidor MCP para agentes'],
  cmpAi: 'com IA',

  dlTitle: 'Instalar o GitWand',
  dlMac: 'Apple Silicon e Intel',
  dlAll: 'Todos os arquivos, e os gerenciadores de pacotes',

  faqTitle: 'Perguntas',
  faq: [
    ['O GitWand é mesmo grátis?', 'Sim. É de código aberto sob a licença MIT: você pode usar, modificar e compartilhar. Não há conta nem versão paga.'],
    ['Preciso de agentes de IA para usar?', 'Não. Uma tarefa é uma pasta e uma branch, e pode ser você quem trabalha nela. A interface clássica também está lá, e cada recurso de IA fica desligado até você configurá-lo.'],
    ['Venho do GitWand 3. O que muda?', 'O primeiro início da versão 4 mostra as duas interfaces e pergunta qual abrir. A clássica é a que você conhece. Ele também pergunta, uma vez, quais repositórios manter.'],
    ['Meu código sai da minha máquina?', 'Não por conta própria. O GitWand trabalha localmente, e o motor não usa nenhum modelo. Se você conectar um provedor de IA ou um agente, ele recebe o que você envia. O GitWand também envia estatísticas de abertura anônimas (versão, sistema, idioma, interface), sem dados de repositórios, e uma configuração as desliga.'],
    ['Funciona com meu servidor Git?', 'Funciona com qualquer repositório Git. Pull requests têm suporte no GitHub, GitLab, Bitbucket, Azure DevOps, Gitea e Forgejo.'],
    ['Como instalo o servidor MCP?', 'Com o Claude Code: claude mcp add gitwand -- npx -y @gitwand/mcp. O guia cobre Claude Desktop, Cursor, Windsurf e os demais.'],
  ],

  blog: 'Do blog',
  people: 'Feito por',
  peopleYou: 'e você? Abra seu primeiro pull request',
  sponsor: 'O GitWand é grátis, e mantido por uma pessoa com colaboradores. O patrocínio paga o tempo que isso leva.',
  sponsorCta: 'Patrocinar o trabalho',
}

const zhCN: HomeStrings = {
  h1: ['一个仓库。', '多个代理。', '各有各的分支。'],
  h2: 'GitWand 4：草图已成为应用。',
  sub: '一款原生 Git 客户端，每个任务都有自己的文件夹和分支。代理并行工作，冲突发生之前您就能看到，而那些本来就无需决定的冲突会自行解决。',
  cta: '下载 GitWand',
  guide: '工作区如何运作',
  meta: '免费，MIT 许可，无需账号。支持 macOS、Linux 和 Windows。',
  figAlt: 'GitWand 4 的工作区，一半是线稿，一半是真实截图：左侧是任务，中间是所选任务的更改，右侧是工具。',
  figRange: '从草图到应用',
  figSketch: '草图',
  figApp: '应用',
  noteCollide: '将与另一个任务冲突',
  noteFiles: '任务更改了什么',
  noteTools: '所有工具，就在旁边',

  pathTitle: '一个任务，从第一条指令到合并',
  pathSub: '它从 main 出发，经过三个地方，再回来。',
  stops: [
    { name: '会话', title: '启动代理，或者只开一个终端', text: '在任务自己的文件夹中运行 Claude Code、Codex、OpenCode、Vibe 或 Antigravity。侧边栏会显示谁在工作、谁在等您回答、谁已完成。', alt: '尚未运行任何内容的任务：终端、五个代理、后台运行或操作。' },
    { name: '文件', title: '查看更改，然后提交', text: '任务离开目标分支以来的全部更改，连同差异、编辑器和提交。面板会说明提交将使用哪个名字。', alt: '文件模式：已更改文件的列表，以及 session.ts 的差异。' },
    { name: '集成', title: '把成果带回来', text: '从目标更新、推送、打开拉取请求、跟踪检查、合并。一次一步，每一步都说明它在等什么。', alt: '集成模式：更新、推送和拉取请求、检查与合并。' },
  ],

  hitTitle: '两个任务即将冲突。您现在就知道。',
  hitText: 'GitWand 在内存中模拟合并：每个任务与其目标，以及同一仓库的任务两两之间。行上的数字表示有多少文件需要您决定，此时还来得及调整顺序。',
  hitNote: '只读取已提交的内容，不会改动您的文件。',
  hitDecide: '1 处需要决定',
  hitAlt: '两个分支从 main 出发：fix-login 和 rate-limits。两者都更改了 session.ts，路径在那里相遇。',

  engTitle: '机器可以解决的，与只有您能决定的',
  engText: '大多数冲突并不是分歧：同样的修改出现两次、只有一侧改动、行的顺序不同。八条确定性规则会解决它们，每次都附带评分和可读的记录。其余的保持打开，留给您。',
  engFact: '在我们重放的公开项目中，引擎能解决 23%（express）到 76%（vue）的冲突片段。这取决于代码，所以我们两者都公布。',
  engFactLink: '基准测试，以及如何运行',
  engCta: '引擎如何运作',
  engDone: '已解决',
  engOpen: '由您决定',
  engRules: ['只有一侧改动', '两侧改动相同', '两个不同的答案'],

  ownTitle: '代理工作，您来决定。',
  own: [
    ['允许，或拒绝', '当 Claude Code 请求权限时，GitWand 会显示确切的命令。允许一次，或说明理由后拒绝。'],
    ['划定界限', '禁止某个任务的代理执行 git push、git commit，或两者。这是保护，而非保证：代理打开期间，GitWand 会列出绕过它的提交。'],
    ['回到之前', '开启时光机后，GitWand 会在代理工作前后保留还原点。任务可以回到您选择的那一个。'],
    ['放手让它做', '在后台启动运行，将其保存为操作，或让机器人在 GitHub 拉取请求的 CI 失败时启动它。'],
  ],

  twoTitle: '您熟悉的 GitWand 仍在这里',
  twoText: '经典界面保留了标签页、Git 树、拉取请求和合并编辑器。您可以选择打开哪一个，并随时切换到另一个，仓库和设置都相同。',
  twoLink: '详细了解经典界面',
  twoAlt: '经典界面，显示 fix-login 的同一个提交。',

  elseTitle: '同一个引擎，就在您工作的地方',
  else: [
    ['终端', '从脚本或 CI 中解决合并，或预测合并。'],
    ['VS Code', '编辑器中的引擎，每个冲突旁都有它的理由。'],
    ['AI 代理', 'MCP 服务器：您的代理可以使用引擎，并获得未解决部分的记录。'],
  ],
  copy: '复制',
  copied: '已复制',

  cmpTitle: '与其他客户端相比',
  cmpLink: '完整对比',
  cmpRows: ['用规则而非 AI 解决冲突', '免费且开源', '原生，无 Electron', '面向代理的 MCP 服务器'],
  cmpAi: '借助 AI',

  dlTitle: '获取 GitWand',
  dlMac: 'Apple Silicon 与 Intel',
  dlAll: '所有文件与包管理器',

  faqTitle: '常见问题',
  faq: [
    ['GitWand 真的免费吗？', '是的。它以 MIT 许可开源：您可以使用、修改和分享。没有账号，也没有付费版本。'],
    ['必须使用 AI 代理吗？', '不需要。任务就是一个文件夹和一个分支，您可以自己在其中工作。经典界面也在，所有 AI 功能在您配置之前都是关闭的。'],
    ['我来自 GitWand 3，有什么变化？', '第 4 版首次启动时会展示两种界面，并询问打开哪一个。经典界面就是您熟悉的那个。它还会询问一次要保留哪些仓库。'],
    ['我的代码会离开我的电脑吗？', '不会自行离开。GitWand 在本地工作，引擎不使用任何模型。如果您连接了 AI 提供商或代理，它会收到您发送的内容。GitWand 还会发送匿名的启动统计（版本、系统、语言、界面），不含任何仓库数据，可在设置中关闭。'],
    ['支持我的 Git 托管平台吗？', '它适用于任何 Git 仓库。拉取请求支持 GitHub、GitLab、Bitbucket、Azure DevOps、Gitea 和 Forgejo。'],
    ['如何安装 MCP 服务器？', '使用 Claude Code：claude mcp add gitwand -- npx -y @gitwand/mcp。指南涵盖 Claude Desktop、Cursor、Windsurf 等。'],
  ],

  blog: '来自博客',
  people: '作者',
  peopleYou: '还有您？提交您的第一个拉取请求',
  sponsor: 'GitWand 免费，由一个人与贡献者共同维护。赞助可以换来所需的时间。',
  sponsorCta: '赞助这项工作',
}

export type Locale = 'en' | 'fr' | 'es' | 'pt-BR' | 'zh-CN'
export const HOME: Record<Locale, HomeStrings> = { en, fr, es, 'pt-BR': ptBR, 'zh-CN': zhCN }
