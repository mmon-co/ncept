import type {
  ChatSetup,
  HostCapability,
  ExactPatchRef,
  JsonSchema,
  LessonReading,
  MissionPathReading,
  Mission,
  MissionRunReading,
  ModeEntry,
  ModeSwitchDefault,
  NodeId,
  Request,
  SessionRef,
  Theory,
  TheoryRequirement,
} from "@mmon-co/ncept-core";
import type { ProfileDirectory } from "./directory.js";

/** The host supplies both judge and assess with the concrete JSON reply schema. */
export type ModelRequest = Extract<Request, { kind: "judge" | "assess" }> & Readonly<{ schema: JsonSchema }>;
export type Model = (request: ModelRequest) => Promise<unknown>;
export interface Proposal {
  readonly kind: string;
  readonly title: string;
  readonly description: string;
  readonly detail: unknown;
  readonly defaultAccepted?: boolean;
}
export type Confirm = (proposal: Proposal) => Promise<boolean>;
export type ModeSwitch = ModeSwitchDefault & Readonly<{ entry?: ModeEntry }>;
export interface HostToolResult {
  readonly content: unknown;
  /** The front end, not the host, changes its active conversation and applies carry. */
  readonly switch?: ModeSwitch;
}
export interface HostTool {
  readonly name: string;
  readonly description: string;
  readonly schema: JsonSchema;
  run(args: unknown): Promise<HostToolResult>;
}
export type HostChatSetup = Omit<ChatSetup, "tools"> &
  Readonly<{ tools: readonly HostTool[]; capabilities: readonly HostCapability[] }>;
export interface HostSession {
  readonly id: SessionRef;
  readonly surface: string;
  readonly mode: string;
  readonly entry?: ModeEntry;
}
export type DueCheckIn = Readonly<{ milestone?: NodeId; required: boolean; final?: true }>;
export interface MissionReading {
  readonly mission: Mission;
  readonly run: MissionRunReading;
  readonly next: readonly LessonReading[];
  readonly path?: MissionPathReading;
  readonly checkIn?: DueCheckIn;
}
export interface HostReading {
  readonly missions: readonly MissionReading[];
  readonly dueReview: readonly NodeId[];
}
export interface HubRelease {
  readonly ref: ExactPatchRef;
  readonly version: string;
  readonly url: string;
}
export interface ImportResult {
  readonly missions: readonly string[];
  readonly sessions: readonly SessionRef[];
}
export interface HostConfig {
  readonly theory: TheoryRequirement;
  readonly theories: readonly string[];
  /** IANA zone for learner-days; defaults to the local machine's configured zone. */
  readonly timezone?: string;
  /** Positive Session budget in minutes; defaults to 20. */
  readonly sessionLength?: number;
}
export type SessionOpening = Readonly<{ mode: string; entry?: ModeEntry; resume?: SessionRef; mission?: string }> &
  Readonly<{
    skip?:
      | { mission: string; kind: "skip-lesson" }
      | { mission: string; kind: "skip-to"; stop: Pick<LessonReading, "kind" | "number"> };
  }>;
/** Learner entry controls; resolved against current Profile state by its writing tutor. */
export type SessionIntent =
  | Readonly<{ kind: "skip-lesson"; missionId: string }>
  | Readonly<{ kind: "skip-to"; missionId: string; stop: Pick<LessonReading, "kind" | "number"> }>
  | Readonly<{ kind: "continue" | "revise-lesson" | "revise-route"; missionId: string }>
  | Readonly<{ kind: "tell-tutor"; missionId: string; request: string }>
  | Readonly<{ kind: "new-mission" }>;
/** The current learning state refuses this entry. */
export class SessionEntryRefused extends Error {
  override readonly name = "SessionEntryRefused";
}
/** pi loads extensions with separate module caches, so constructor identity is not shared. */
export function isSessionEntryRefused(error: unknown): error is SessionEntryRefused {
  return error instanceof Error && error.name === "SessionEntryRefused";
}
export interface Host {
  readonly profile: ProfileDirectory;
  readonly sessions: {
    open(input: SessionOpening): Promise<HostSession>;
    begin(intent: SessionIntent): Promise<HostSession>;
    turn(session: HostSession, input: Readonly<{ learnerMessage?: string }>): Promise<HostChatSetup>;
    /** End admission immediately, leaving Theory judgments pending. */
    end(session: HostSession): Promise<void>;
    /** Finish pending Theory closes without holding up other Session operations. */
    closePending(): Promise<void>;
    close(session: HostSession): Promise<void>;
  };
  readonly missions: {
    list(): Promise<readonly MissionReading[]>;
    create(mission: Mission): Promise<void>;
    revise(mission: Mission): Promise<void>;
    retire(id: string, outcome: "achieved" | "abandoned"): Promise<void>;
  };
  reading(): Promise<HostReading>;
  readonly hub: {
    pull(address: string): Promise<ExactPatchRef>;
    signIn(): Promise<void>;
    publish(
      input: Readonly<{
        patch: ExactPatchRef;
        version: string;
        title: string;
        description?: string;
        missions?: readonly string[];
      }>,
    ): Promise<HubRelease>;
    /**
     * Publish one Mission's map (its targets and their prerequisites) as a new Hub release and
     * return its link. Unlisted unless asked otherwise; signs in first when needed.
     */
    share(
      input: Readonly<{ mission: string; title: string; visibility?: "public" | "unlisted"; signIn?: false }>,
    ): Promise<HubRelease>;
    exportTo(destination: "web"): Promise<void>;
    importFrom(source: "web"): Promise<ImportResult>;
  };
  readonly config: {
    read(): Promise<HostConfig>;
    update(config: HostConfig): Promise<void>;
  };
}
export interface HubOptions {
  /** Product/version token for anonymous Hub reads; defaults to @mmon-co/ncept-local's installed version. */
  readonly userAgent?: string;
  /** Application base URL, including /ncept on the hosted product. Defaults to https://co.mmon.co/ncept. */
  readonly url?: string;
  /** Public native-client metadata document for issuers using CIMD instead of dynamic registration. */
  readonly clientMetadataUrl?: string;
  /** Outside the Profile; defaults to credentialsPath(). */
  readonly credentialsFile?: string;
  /** Front ends may present this URL themselves; otherwise the system browser is opened. */
  readonly openUrl?: (url: string) => Promise<void>;
}
export interface OpenHostOptions<S> {
  readonly hub?: HubOptions;
  readonly profileDir: string;
  /** Executable values supplied by the front end, resolved with Core's resolveTheory. */
  readonly theories: readonly Theory<S>[];
  readonly model: Model;
  readonly confirm: Confirm;
  /** Receives failures from the background recovery sweep. */
  readonly onCloseError?: (error: unknown) => void;
}
export { openHost } from "./learning.js";
