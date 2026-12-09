import type { Lesson, LessonPosition, MissionPath, Theory, EstimateContext } from "./theory.js";
import type { NodeId } from "../patch/index.js";
/** Number is a future address, independent of Session attachment order. */
export type LessonReading = Lesson & Readonly<{ number: number; cleared: boolean; minutes?: number }>;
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
    for (const { number, name, nodes, cleared } of numbered)
      if (cleared && number < current) previousCleared = { number, ...(name === undefined ? {} : { name }), nodes };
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

/** Numbering is structural and includes cleared Lessons. The Theory estimates costs and supplies
 * progress unless the host supplies Nodes for Lesson clearance. */
export function readMissionPath(
  path: MissionPath,
  theory: PathTheory,
  context: EstimateContext,
  clearedLessonNodes?: readonly NodeId[],
): MissionPathReading {
  let number = 0;
  const progress =
    clearedLessonNodes === undefined
      ? theory.progress(
          context.graph,
          context.projection,
          path.sections.flatMap(({ lessons }) => lessons.flatMap(({ nodes }) => nodes)),
        )
      : undefined;
  const cleared = (id: NodeId) =>
    clearedLessonNodes !== undefined
      ? clearedLessonNodes.includes(id)
      : progress?.[id] !== undefined && progress[id].status !== "open";
  const estimateScope = prepareEstimate(theory, context);
  const estimate = estimateScope(path.sections.flatMap(({ lessons }) => lessons));
  return {
    ...(path.validUntil === undefined ? {} : { validUntil: path.validUntil }),
    sections: path.sections.map((section, index) => ({
      number: index + (path.zeroBased ? 0 : 1),
      milestone: section.milestone,
      lessons: section.lessons.map((lesson) => ({
        ...lesson,
        number: lesson.numbered ? ++number : number + (lesson.numberOffset ?? 0),
        cleared: isNumberedStop(lesson) && lesson.nodes.every(cleared),
        minutes: estimateScope([lesson]).minutes,
      })),
      minutesLeft: estimateScope(section.lessons).minutes,
    })),
    warnings: path.warnings,
    lessonCount: path.sections.reduce((total, section) => total + section.lessons.filter(isNumberedStop).length, 0),
    minutesLeft: estimate.minutes,
    rough: estimate.rough,
  };
}
