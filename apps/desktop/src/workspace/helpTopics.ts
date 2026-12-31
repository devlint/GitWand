/**
 * helpTopics.ts: the help pane's topics. Pure data: each topic is a list of
 * workspace string keys, one per paragraph, step or bullet, so no string
 * carries markup and the pane renders the sections from these arrays.
 */
import type { WorkspaceKey } from "../locales/workspace/en";

export type HelpTopicId = "welcome" | "background-runs" | "actions" | "bots" | "guardrails";

export interface HelpTopic {
  id: HelpTopicId;
  title: WorkspaceKey;
  /** One line, for the topic list. */
  blurb: WorkspaceKey;
  /** What it is for: one paragraph per key. */
  intro: readonly WorkspaceKey[];
  /** The Example section's paragraphs; absent: no section. */
  example?: readonly WorkspaceKey[];
  /** Shown verbatim in a <pre> after the example's paragraphs. */
  exampleCode?: WorkspaceKey;
  /** How to: one numbered step per key. */
  steps?: readonly WorkspaceKey[];
  /** Good to know: one bullet per key. */
  notes?: readonly WorkspaceKey[];
  seeAlso?: readonly HelpTopicId[];
}

export const HELP_TOPICS: readonly HelpTopic[] = [
  {
    id: "welcome",
    title: "help.welcome.title",
    blurb: "help.welcome.blurb",
    intro: ["help.welcome.intro1", "help.welcome.intro2"],
    example: ["help.welcome.example1"],
    steps: ["help.welcome.step1", "help.welcome.step2", "help.welcome.step3", "help.welcome.step4", "help.welcome.step5"],
    notes: ["help.welcome.note1", "help.welcome.note2", "help.welcome.note3", "help.welcome.note4", "help.welcome.note5"],
    seeAlso: ["background-runs", "actions"],
  },
  {
    id: "background-runs",
    title: "help.runs.title",
    blurb: "help.runs.blurb",
    intro: ["help.runs.intro1", "help.runs.intro2"],
    example: ["help.runs.example1"],
    steps: [
      "help.runs.step1",
      "help.runs.step2",
      "help.runs.step3",
      "help.runs.step4",
      "help.runs.step5",
      "help.runs.step6",
      "help.runs.step7",
    ],
    notes: ["help.runs.note1", "help.runs.note2", "help.runs.note3", "help.runs.note4", "help.runs.note5", "help.runs.note6", "help.runs.note7"],
    seeAlso: ["actions", "welcome"],
  },
  {
    id: "actions",
    title: "help.actions.title",
    blurb: "help.actions.blurb",
    intro: ["help.actions.intro1", "help.actions.intro2"],
    example: ["help.actions.example1"],
    exampleCode: "help.actions.exampleFile",
    steps: ["help.actions.step1", "help.actions.step2", "help.actions.step3", "help.actions.step4", "help.actions.step5"],
    notes: ["help.actions.note1", "help.actions.note2", "help.actions.note3", "help.actions.note4", "help.actions.note5"],
    seeAlso: ["background-runs", "welcome", "bots"],
  },
  {
    id: "bots",
    title: "help.bots.title",
    blurb: "help.bots.blurb",
    intro: ["help.bots.intro1", "help.bots.intro2"],
    example: ["help.bots.example1"],
    exampleCode: "help.bots.exampleFile",
    steps: ["help.bots.step1", "help.bots.step2", "help.bots.step3", "help.bots.step4", "help.bots.step5"],
    notes: [
      "help.bots.note1",
      "help.bots.note2",
      "help.bots.note3",
      "help.bots.note4",
      "help.bots.note5",
      "help.bots.note6",
      "help.bots.note7",
    ],
    seeAlso: ["actions", "background-runs"],
  },
  {
    id: "guardrails",
    title: "help.guardrails.title",
    blurb: "help.guardrails.blurb",
    intro: ["help.guardrails.intro1", "help.guardrails.intro2"],
    example: ["help.guardrails.example1"],
    steps: ["help.guardrails.step1", "help.guardrails.step2", "help.guardrails.step3", "help.guardrails.step4"],
    notes: ["help.guardrails.note1", "help.guardrails.note2", "help.guardrails.note3", "help.guardrails.note4", "help.guardrails.note5", "help.guardrails.note6", "help.guardrails.note7", "help.guardrails.note8"],
    seeAlso: ["background-runs", "welcome"],
  },
];

export function isHelpTopicId(x: unknown): x is HelpTopicId {
  return typeof x === "string" && HELP_TOPICS.some((t) => t.id === x);
}

export function helpTopic(id: HelpTopicId): HelpTopic {
  const t = HELP_TOPICS.find((topic) => topic.id === id);
  if (!t) throw new Error(`unknown help topic: ${id}`);
  return t;
}

/** A page section after the intro, in page order. */
export type HelpSection = "example" | "howto" | "notes" | "seealso";

/** The sections a topic's page renders: one whose array is absent or empty is left out; the Example renders with paragraphs or code. */
export function helpSections(t: HelpTopic): HelpSection[] {
  const out: HelpSection[] = [];
  if (t.example?.length || t.exampleCode) out.push("example");
  if (t.steps?.length) out.push("howto");
  if (t.notes?.length) out.push("notes");
  if (t.seeAlso?.length) out.push("seealso");
  return out;
}

/** Every key a topic renders, in order (title, blurb, intro, example, exampleCode, steps, notes). */
export function helpTopicKeys(t: HelpTopic): WorkspaceKey[] {
  return [
    t.title,
    t.blurb,
    ...t.intro,
    ...(t.example ?? []),
    ...(t.exampleCode ? [t.exampleCode] : []),
    ...(t.steps ?? []),
    ...(t.notes ?? []),
  ];
}
