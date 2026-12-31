import { describe, expect, it } from "vitest";
import en, { type WorkspaceKey } from "../../locales/workspace/en";
import fr from "../../locales/workspace/fr";
import es from "../../locales/workspace/es";
import ptBR from "../../locales/workspace/pt-BR";
import zhCN from "../../locales/workspace/zh-CN";
import { HELP_TOPICS, helpSections, helpTopic, helpTopicKeys, isHelpTopicId, type HelpTopic } from "../helpTopics";
import { parseActionFile } from "../actionFile";
import { parseBotFile } from "../botFile";
import { ACTION_VARIABLES } from "../actionVariables";

const DICTS = { en, fr, es, "pt-BR": ptBR, "zh-CN": zhCN } as Record<string, Record<string, string>>;

// [help key, the label keys it quotes]. Each label is quoted with the language's own value.
const QUOTES: Array<[WorkspaceKey, WorkspaceKey[]]> = [
  ["help.welcome.intro2", ["palette.backToClassic"]],
  ["help.welcome.step2", ["sidebar.newTask"]],
  ["help.welcome.step3", ["modeSession", "modeFiles", "modeIntegration"]],
  ["help.welcome.step4", ["rail.view.tree", "rail.view.pr", "rail.view.restore", "rail.view.guardrails", "rail.view.help"]],
  ["help.welcome.note2", ["rail.view.restore"]],
  ["help.welcome.note3", ["feed.bell"]],
  ["help.welcome.note4", ["row.archive"]],
  ["help.runs.example1", ["run.levelWrite"]],
  ["help.runs.step1", ["run.menuItem"]],
  ["help.runs.step2", ["run.instruction"]],
  ["help.runs.step3", ["run.agent"]],
  ["help.runs.step4", ["run.level", "run.levelWrite", "run.levelRead"]],
  ["help.runs.step5", ["run.turns", "run.steps", "run.budget", "run.setDollarLimit"]],
  ["help.runs.step6", ["run.start"]],
  ["help.runs.step7", ["run.followPlaceholder", "run.send", "run.stop"]],
  ["help.runs.note1", ["run.levelWrite", "run.levelRead"]],
  ["help.runs.note2", ["perm.allow", "perm.deny"]],
  ["help.runs.note3", ["run.levelWrite"]],
  ["help.runs.note4", ["modeSession", "run.continue"]],
  ["help.actions.intro2", ["action.builtin.fixCi", "action.builtin.addressReview"]],
  ["help.actions.example1", ["action.sectionRepo"]],
  ["help.actions.step1", ["action.menuItem"]],
  ["help.actions.step2", ["action.run"]],
  ["help.actions.step3", ["action.newAction", "action.name", "run.instruction", "action.save", "action.edit", "action.delete"]],
  ["help.actions.step5", ["action.fixCiButton", "action.addressReviewButton", "integration.step3"]],
  ["help.actions.note3", ["action.reviewTrust"]],
  ["help.actions.note4", ["run.levelWrite", "action.confirmWriteStart"]],
  ["help.actions.note5", ["action.startWithoutAsking"]],
  ["help.bots.step2", ["action.menuItem", "bot.section"]],
  ["help.bots.step3", ["bot.enable", "run.levelWrite"]],
  ["help.bots.step4", ["modeSession"]],
  ["help.bots.step5", ["modeFiles", "modeIntegration"]],
  ["help.bots.note7", ["integration.giveToAgent"]],
];

describe("help topics", () => {
  it("the topics, welcome first, ids unique", () => {
    expect(HELP_TOPICS.map((t) => t.id)).toEqual(["welcome", "background-runs", "actions", "bots", "guardrails"]);
  });

  it("helpTopic finds each topic by its id", () => {
    for (const t of HELP_TOPICS) expect(helpTopic(t.id)).toBe(t);
  });

  it("every key a topic renders exists in en", () => {
    for (const t of HELP_TOPICS) for (const k of helpTopicKeys(t)) expect(en, k).toHaveProperty([k]);
  });

  it("helpTopicKeys lists the keys in render order", () => {
    const t = helpTopic("actions");
    const keys = helpTopicKeys(t);
    expect(keys.slice(0, 4)).toEqual(["help.actions.title", "help.actions.blurb", "help.actions.intro1", "help.actions.intro2"]);
    expect(keys.indexOf("help.actions.exampleFile")).toBe(keys.indexOf("help.actions.example1") + 1);
    expect(keys.indexOf("help.actions.step1")).toBe(keys.indexOf("help.actions.exampleFile") + 1);
    expect(keys[keys.length - 1]).toBe("help.actions.note5");
    const sections = [t.intro, t.example ?? [], t.exampleCode ? [t.exampleCode] : [], t.steps ?? [], t.notes ?? []];
    expect(keys).toHaveLength(2 + sections.reduce((n, s) => n + s.length, 0));
  });

  it("the registry holds the planned sections of each topic", () => {
    const shape = HELP_TOPICS.map((t) => ({
      id: t.id,
      intro: t.intro.length,
      example: t.example?.length ?? 0,
      code: t.exampleCode ?? null,
      steps: t.steps?.length ?? 0,
      notes: t.notes?.length ?? 0,
      seeAlso: t.seeAlso,
    }));
    expect(shape).toEqual([
      { id: "welcome", intro: 2, example: 1, code: null, steps: 5, notes: 5, seeAlso: ["background-runs", "actions"] },
      { id: "background-runs", intro: 2, example: 1, code: null, steps: 7, notes: 7, seeAlso: ["actions", "welcome"] },
      { id: "actions", intro: 2, example: 1, code: "help.actions.exampleFile", steps: 5, notes: 5, seeAlso: ["background-runs", "welcome", "bots"] },
      { id: "bots", intro: 2, example: 1, code: "help.bots.exampleFile", steps: 5, notes: 7, seeAlso: ["actions", "background-runs"] },
      { id: "guardrails", intro: 2, example: 1, code: null, steps: 4, notes: 8, seeAlso: ["background-runs", "welcome"] },
    ]);
  });

  it("every see-also link is a known topic other than itself", () => {
    for (const t of HELP_TOPICS) {
      for (const l of t.seeAlso ?? []) {
        expect(isHelpTopicId(l), `${t.id} -> ${l}`).toBe(true);
        expect(l).not.toBe(t.id);
      }
    }
  });

  it("each topic has a title, a blurb and at least one intro paragraph; titles differ", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      for (const t of HELP_TOPICS) {
        expect(d[t.title], `${code} ${t.id}`).toBeTruthy();
        expect(d[t.blurb], `${code} ${t.id}`).toBeTruthy();
        expect(t.intro.length).toBeGreaterThan(0);
        for (const k of t.intro) expect(d[k], `${code} ${k}`).toBeTruthy();
      }
      const titles = HELP_TOPICS.map((t) => d[t.title]);
      expect(new Set(titles).size, code).toBe(titles.length);
    }
  });

  it("each quoted label is the language's own value", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      for (const [k, labels] of QUOTES) {
        for (const l of labels) {
          expect(d[l], `${code} ${l}`).toBeTruthy();
          expect(d[k], `${code} ${k} ${l}`).toContain(d[l]);
        }
      }
    }
  });

  it("the contextual buttons name the built-in Actions as the list does, in every language", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      expect(d["action.fixCiButton"], code).toContain(d["action.builtin.fixCi"]);
      expect(d["action.addressReviewButton"], code).toContain(d["action.builtin.addressReview"]);
    }
  });

  it("the main checkout is explained the first time a topic names it (en)", () => {
    const e = en as Record<string, string>;
    for (const t of HELP_TOPICS) {
      const first = helpTopicKeys(t).find((k) => e[k].includes("main checkout"));
      if (first) expect(e[first], `${t.id} ${first}`).toContain("the folder you cloned");
    }
    // Each language's runs and Actions steps carry the explanation the welcome topic gives.
    const cloned: Record<string, string> = { en: "folder you cloned", fr: "dossier que vous avez cloné", es: "carpeta que clonaste", "pt-BR": "pasta que você clonou", "zh-CN": "你克隆的那个文件夹" };
    for (const [code, d] of Object.entries(DICTS)) {
      for (const k of ["help.welcome.step1", "help.runs.step1", "help.actions.step1"]) expect(d[k], `${code} ${k}`).toContain(cloned[code]);
    }
  });

  it("the file-name rule says what run_actions.rs accepts, in every language", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      expect(d["help.actions.step4"], code).toContain("64");
      expect(d["help.actions.step4"], code).toContain(".md");
    }
  });

  it("the palette shortcut says Ctrl+K works outside a terminal, in every language", () => {
    const outside: Record<string, string> = { en: "outside a terminal", fr: "hors d'un terminal", es: "fuera de un terminal", "pt-BR": "fora de um terminal", "zh-CN": "在终端之外" };
    for (const [code, d] of Object.entries(DICTS)) expect(d["help.welcome.step5"], code).toContain(outside[code]);
  });

  it("the runs topic is titled as the run form, in every language", () => {
    for (const [code, d] of Object.entries(DICTS)) expect(d["help.runs.title"], code).toBe(d["run.formTitle"]);
  });

  it("the example file parses in every language and the example names it", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      const r = parseActionFile("tests.md", d["help.actions.exampleFile"]);
      expect(r.ok, code).toBe(true);
      if (r.ok) {
        expect(r.action).toMatchObject({ agent: "claude", level: "write", maxTurns: 40 });
        expect(r.action.name, code).not.toBe("tests");
        expect(d["help.actions.example1"], code).toContain(r.action.name);
        for (const v of ["branch", "target", "diff"]) expect(r.action.instruction, `${code} ${v}`).toContain(`{${v}}`);
      }
    }
  });

  it("the Bot example file parses in every language and the example names it", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      const r = parseBotFile("fix-ci.md", d["help.bots.exampleFile"]);
      expect(r.ok, code).toBe(true);
      if (r.ok) expect(r.bot, code).toMatchObject({ on: "ci-failed", action: "fix-ci", perDay: 3 });
      expect(d["help.bots.example1"], code).toContain(".gitwand/bots/");
    }
  });

  it("the push-block limits are all named, in every language", () => {
    const limits: Record<string, string[]> = {
      en: ["git push, git send-pack, git http-push", "any git alias", "added to the PATH later", "through gh or a forge's API", "GIT_CONFIG_PARAMETERS", "git lfs push", "by its full path", "changes its PATH", "git rebase --exec", "On macOS and Linux", "On Windows", "git send-pack with a URL", "an emptied environment", "PowerShell", "2.18", "2.46.0"],
      fr: ["git push, git send-pack, git http-push", "tout alias git", "ajouté au PATH ensuite", "avec gh ou l'API d'une forge", "GIT_CONFIG_PARAMETERS", "git lfs push", "par son chemin complet", "modifie son PATH", "git rebase --exec", "Sous macOS et Linux", "Sous Windows", "git send-pack avec une URL", "un environnement vidé", "PowerShell", "2.18", "2.46.0"],
      es: ["git push, git send-pack, git http-push", "cualquier alias de git", "añadido al PATH después", "con gh o con la API de una forja", "GIT_CONFIG_PARAMETERS", "git lfs push", "por su ruta completa", "cambia su PATH", "git rebase --exec", "En macOS y Linux", "En Windows", "git send-pack con una URL", "un entorno vaciado", "PowerShell", "2.18", "2.46.0"],
      "pt-BR": ["git push, git send-pack, git http-push", "qualquer alias do git", "adicionado ao PATH depois", "com gh ou com a API de uma forja", "GIT_CONFIG_PARAMETERS", "git lfs push", "pelo caminho completo", "altera o próprio PATH", "git rebase --exec", "No macOS e no Linux", "No Windows", "git send-pack com uma URL", "um ambiente limpo", "PowerShell", "2.18", "2.46.0"],
      "zh-CN": ["git push、git send-pack、git http-push", "任何 git 别名", "之后才作为 git 命令加入 PATH", "gh 或代码托管平台 API", "GIT_CONFIG_PARAMETERS", "git lfs push", "用完整路径运行 git", "修改自身 PATH", "git rebase --exec", "在 macOS 和 Linux 上", "在 Windows 上", "带 URL 的 git send-pack", "清空的环境变量", "PowerShell", "2.18", "2.46.0"],
    };
    for (const [code, d] of Object.entries(DICTS)) {
      for (const l of limits[code]) expect(d["help.runs.note7"], `${code} ${l}`).toContain(l);
      expect(d["help.runs.note7"], code).not.toContain("2.31");
    }
  });

  it("no help string names the dropped 2.31 floor", () => {
    for (const [code, d] of Object.entries(DICTS)) for (const [k, v] of Object.entries(d)) if (k.startsWith("help.")) expect(v, `${code} ${k}`).not.toContain("2.31");
  });

  it("the variables bullet names every variable, in every language", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      for (const v of ACTION_VARIABLES) expect(d["help.actions.note1"], `${code} ${v}`).toContain(`{${v}}`);
    }
  });

  it("help strings carry no markup and no stray placeholder", () => {
    for (const [code, d] of Object.entries(DICTS)) {
      for (const [k, v] of Object.entries(d)) {
        if (!k.startsWith("help.")) continue;
        expect(v, `${code} ${k}`).not.toMatch(/<|\*\*|`|\]\(/);
        if (k !== "help.named") expect(v, `${code} ${k}`).not.toMatch(/\{\d+\}/);
      }
      expect(d["help.named"], code).toContain("{0}");
    }
  });

  it("isHelpTopicId accepts the four ids only", () => {
    for (const id of ["welcome", "background-runs", "actions", "bots"]) expect(isHelpTopicId(id)).toBe(true);
    for (const x of ["", "help", "Welcome", "runs", "tree", null, undefined, 1, {}]) expect(isHelpTopicId(x)).toBe(false);
  });
});

describe("helpSections", () => {
  const bare: HelpTopic = { id: "welcome", title: "help.welcome.title", blurb: "help.welcome.blurb", intro: ["help.welcome.intro1"] };

  it("every section of a full topic, in page order", () => {
    expect(helpSections(helpTopic("actions"))).toEqual(["example", "howto", "notes", "seealso"]);
  });

  it("absent or empty arrays render no section", () => {
    expect(helpSections(bare)).toEqual([]);
    expect(helpSections({ ...bare, example: [], steps: [], notes: [], seeAlso: [] })).toEqual([]);
  });

  it("an Example with only its code still renders", () => {
    expect(helpSections({ ...bare, exampleCode: "help.actions.exampleFile" })).toEqual(["example"]);
  });
});
