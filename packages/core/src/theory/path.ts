import type { Lesson, LessonPosition, MissionPath, Theory, EstimateContext } from "./theory.js";
import { contentDigest } from "../digest.js";
import type { NodeId } from "../patch/index.js";
/** Number is a future address, independent of Session attachment order. */
export type LessonReading = Lesson &
  Readonly<{ number: number; cleared: boolean; origin?: "lesson" | "credited"; minutes?: number }>;
export type MissionPathReading = Readonly<{
  validUntil?: string;
  sections: readonly {
    /** Displayed milestone number: 0 for a first milestone no unclaimed Lesson precedes, else counting from 1. */
    readonly number: number;
    readonly milestone: NodeId;
    readonly lessons: readonly LessonReading[];
    readonly minutesLeft: number;
  }[];
  warnings: MissionPath["warnings"];
  lessonCount: number;
  minutesLeft: number;
  rough: boolean;
}>;
/** Numbering is a Theory-declared fact, never inferred from a kind name. */
export const isNumberedStop = (stop: Pick<Lesson, "numbered">) => stop.numbered;

/** Placement can have a Lesson address without counting toward the Lesson total. */
export const isCountedLesson = (stop: Pick<LessonReading, "numbered" | "number">) => stop.numbered && stop.number > 0;

/** Number all structural stops before applying progress or estimates. */
export function numberMissionPath(path: MissionPath) {
  let lessonCount = 0;
  const sections = path.sections.map(({ milestone, lessons }, index) => {
    const number = index + (path.zeroBased ? 0 : 1);
    // Only a lone placement Lesson takes 0. With prerequisites, keep the whole span at distinct addresses.
    const placement = number === 0 && lessons.filter(isNumberedStop).length === 1;
    return {
      number,
      milestone,
      lessons: lessons.map((lesson) => ({
        lesson,
        number: isNumberedStop(lesson) ? (placement ? 0 : ++lessonCount) : lessonCount + (lesson.numberOffset ?? 0),
      })),
    };
  });
  return { sections, lessonCount };
}

/** "Here": the first numbered Lesson on the path with an open Node, read afresh each turn.
 * A chat Session on a Mission works here; the stops after it are what comes next. */
export function lessonHere(
  reading: MissionPathReading,
): { lesson: LessonReading; section: MissionPathReading["sections"][number] } | undefined {
  for (const section of reading.sections)
    for (const lesson of section.lessons) if (isNumberedStop(lesson) && !lesson.cleared) return { lesson, section };
  return undefined;
}
export function lessonPosition(reading: MissionPathReading, current: number): LessonPosition {
  let previousCleared: LessonPosition["previousCleared"];
  const sections = reading.sections.map(({ number: section, milestone, lessons }) => {
    const numbered = lessons.filter(isNumberedStop);
    for (const { number, name, nodes, cleared, origin } of numbered)
      if (cleared && number < current)
        previousCleared = { number, ...(name === undefined ? {} : { name }), nodes, origin: origin ?? "credited" };
    return { number: section, milestone, cleared: numbered.every(({ cleared }) => cleared) };
  });
  return { sections, ...(previousCleared === undefined ? {} : { previousCleared }) };
}

export type PathTheory = Pick<Theory<unknown>, "progress" | "estimate" | "prepareEstimate">;

/** Keep each scope independent, including for custom theories without preparation. */
export function prepareEstimate(
  theory: Pick<Theory<unknown>, "estimate" | "prepareEstimate">,
  context: EstimateContext,
) {
  return theory.prepareEstimate?.(context) ?? ((lessons: readonly Lesson[]) => theory.estimate(context, lessons));
}

/** A sitting's stop is identified by its Node set, not its address or name. */
export function lessonStopId(nodes: readonly NodeId[]): string {
  return contentDigest([...new Set(nodes)].sort());
}

/** Numbering is structural and includes cleared Lessons. */
export function readMissionPath(path: MissionPath, theory: PathTheory, context: EstimateContext): MissionPathReading {
  const { sections, lessonCount } = numberMissionPath(path);
  const sat = new Set(context.activities.flatMap(({ satStops }) => satStops));
  const progress = theory.progress(
    context.graph,
    context.projection,
    path.sections.flatMap(({ lessons }) => lessons.flatMap(({ nodes }) => nodes)),
  );
  const cleared = (id: NodeId) => progress[id] !== undefined && progress[id].status !== "open";
  const estimateScope = prepareEstimate(theory, context);
  const estimate = estimateScope(path.sections.flatMap(({ lessons }) => lessons));
  return {
    ...(path.validUntil === undefined ? {} : { validUntil: path.validUntil }),
    sections: sections.map(({ number, milestone, lessons }) => ({
      number,
      milestone,
      lessons: lessons.map(({ lesson, number }): LessonReading => {
        const done = isNumberedStop(lesson) && lesson.nodes.every(cleared);
        return {
          ...lesson,
          number,
          cleared: done,
          ...(done ? { origin: sat.size > 0 && sat.has(lessonStopId(lesson.nodes)) ? "lesson" : "credited" } : {}),
          minutes: estimateScope([lesson]).minutes,
        };
      }),
      minutesLeft: estimateScope(lessons.map(({ lesson }) => lesson)).minutes,
    })),
    warnings: path.warnings,
    lessonCount,
    minutesLeft: estimate.minutes,
    rough: estimate.rough,
  };
}
