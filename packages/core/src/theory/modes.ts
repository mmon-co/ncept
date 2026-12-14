import type { JsonSchema, Program } from "../observations.js";
import type { NodeId, ResolvedGraph, SemanticOperation } from "../patch/index.js";
import type { ChatContext, ChatSetup, MessageDescriptor } from "./theory.js";

/** @public Host-owned capability names a theory may mount, not individual tool names. */
export type HostCapability = "reads" | "materials" | "graph-draft" | "applets" | "web" | "preferences" | "bash";

/** @public Resolved entry facts; the host resolves Lesson selectors before calling the theory. */
export type ModeEntry =
  | Readonly<{
      kind: "goal";
      text: string;
      adoptedPatch?: Readonly<{
        patchId: string;
        digest: string;
        version: string;
        instanceId?: string;
        title: string;
      }>;
    }>
  | Readonly<{ kind: "mission"; id: string }>
  | Readonly<{ kind: "target"; node: NodeId }>
  | Readonly<{
      kind: "checkpoint";
      missionId: string;
      /** The retrospective after the last section; finishing it retires the Mission. */
      final?: true;
      /** Absent for the check-in before the first span, which has no milestone behind it. */
      milestone?: NodeId;
      /** Absent when evidence cleared the milestone without a closed Lesson. */
      sessionId?: string;
      closedAt?: string;
      outcome: unknown;
      closingNote?: string;
    }>;

/** @public Context carried to a new Session; an in-place switch has no carry. */
export type ModeCarry =
  | Readonly<{ kind: "brief"; text?: string }>
  | Readonly<{ kind: "full" }>
  | Readonly<{ kind: "compacted"; focus: string }>;

/** @public An allowed destination and its default carry; mode names belong to the declaring theory. */
export type ModeSwitchDefault =
  | Readonly<{ mode: string; then: "here" }>
  | Readonly<{ mode: string; then: "next" | "aside"; carry: ModeCarry }>;

/** A Theory may give the host typed shorthand for its graph metadata. */
export interface GraphDraftBatch {
  readonly properties: Readonly<Record<string, JsonSchema>>;
  compile(
    input: Readonly<Record<string, unknown>>,
    graph: Pick<ResolvedGraph, "nodes" | "edges">,
    previous: readonly SemanticOperation[],
  ): { operations: readonly SemanticOperation[]; targets?: readonly NodeId[] };
}

/** @public A mode's entry requirement, capabilities, transitions and current tutor setup. */
export type SessionMode<S = unknown> = Readonly<{
  title: string;
  /** Disambiguates the title when picking a mode from an unscoped first message. */
  description?: string;
  /** Initial side-panel tab: "map" or a host Playground identity; absent falls back to Map. */
  frontTab?: string;
  /** Editable text templates offered by the draft's empty note editor, resolved in the reader's locale. */
  noteTemplates?: readonly MessageDescriptor[];
  entry: Readonly<{ required: boolean; kinds: readonly ModeEntry["kind"][] }>;
  capabilities: readonly HostCapability[];
  /**
   * Root tool names mounted on every step of this mode. The host lists the mode's other tools by
   * name and one-line description, and the tutor loads them for the rest of the Session on demand.
   * Absent mounts the whole catalog.
   */
  coreTools?: readonly string[];
  graphDraftBatch?: GraphDraftBatch;
  /** Authoring keys this mode may edit without a graph proposal. */
  metadataKeys?: readonly string[];
  switches: readonly ModeSwitchDefault[];
  setup(ctx: ChatContext<S>): Program<ChatSetup<S>>;
}>;
