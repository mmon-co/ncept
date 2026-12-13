import {
  provenanceOf,
  lastMetadataContribution,
  metadataSetsForEntity,
  metadataSubjectKey,
  type NotebookGraphView,
  NODE_ELABORATE_PROPERTY,
  nodeCascadedProperty,
  route,
  unscopedCopyTagName,
  type NodeId,
  type ResolvedGraph,
} from "@mmon-co/ncept-core/patch";
import { dependentCones } from "./dependent-cone.js";
import {
  LESSON_TAG_PREFIX,
  type Lesson,
  type MissionPath,
  type MissionFuture,
  type PathContext,
  type PathInputs,
  type PathSelection,
  type SuggestContext,
  type Suggestion,
} from "@mmon-co/ncept-core/theory";
import { progressDefault } from "./reading.js";
import type { DefaultState } from "./state.js";
import { REVIEW_PROPERTY, type ReviewSchedule } from "./schedules.js";
export { REVIEW_PROPERTY, validateReviewSchedule, type ReviewSchedule } from "./schedules.js";

export const CHECKED_IN_PROPERTY = "pedagogy:checked-in";

type PathMetadata = Parameters<typeof nodeCascadedProperty>[0];
type TeachingGraph = PathMetadata & Pick<ResolvedGraph, "nodes" | "edges">;

/** Default-theory authoring metadata, not Core graph vocabulary. */
export function pathProperty(graph: PathMetadata, node: NodeId, key: string): unknown {
  return lastMetadataContribution(
    graph,
    metadataSetsForEntity(graph, { kind: "node", id: node }).flatMap((set) => {
      const source = provenanceOf(graph.provenance.metadataProperties, set.id)?.[key]?.at(-1);
      return source === undefined ? [] : [{ value: set.properties[key], source }];
    }),
  )?.value;
}

/** Coarse (`pedagogy:elaborate: true`) Nodes in a section's numbered Lessons, in path order. */
export function sectionCoarseNodes(graph: ResolvedGraph, section: MissionPath["sections"][number]): NodeId[] {
  const seen = new Set<NodeId>();
  const coarse: NodeId[] = [];
  for (const lesson of section.lessons) {
    if (!lesson.numbered) continue;
    for (const node of lesson.nodes) {
      if (seen.has(node) || pathProperty(graph, node, NODE_ELABORATE_PROPERTY) !== true) continue;
      seen.add(node);
      coarse.push(node);
    }
  }
  return coarse;
}

/** Whether the check-in after `milestone` (or before the first section when omitted) cannot be skipped. */
export function checkInRequired(graph: ResolvedGraph, path: MissionPath, milestone?: NodeId): boolean {
  if (milestone === undefined) {
    const first = path.sections[0];
    return first !== undefined && sectionCoarseNodes(graph, first).length > 0;
  }
  const index = path.sections.findIndex((section) => section.milestone === milestone);
  if (index < 0) return false;
  const next = path.sections[index + 1];
  return next === undefined || sectionCoarseNodes(graph, next).length > 0;
}

export function nodeReviewSchedule(graph: ResolvedGraph, node: NodeId): ReviewSchedule {
  // Explicit values were validated when their revision was minted.
  // eslint-disable-next-line typescript/consistent-type-assertions
  const review = nodeCascadedProperty(graph, node, REVIEW_PROPERTY) as ReviewSchedule | undefined;
  return review ?? { kind: pathProperty(graph, node, "pedagogy:milestone") === true ? "never" : "fsrs" };
}

export function nodeAllowsReview(graph: ResolvedGraph, node: NodeId): boolean {
  return nodeReviewSchedule(graph, node).kind !== "never";
}

/** Default-theory hint: an absolute integer, higher first, inherited from tags. */
export function nodePriority(graph: PathMetadata, node: NodeId): number {
  const value = nodeCascadedProperty(graph, node, "pedagogy:priority");
  return typeof value === "number" && Number.isSafeInteger(value) ? value : 0;
}

export const pathMilestone = (graph: PathMetadata, node: NodeId): boolean =>
  pathProperty(graph, node, "pedagogy:milestone") === true;

export const isLessonTag = (name: string): boolean => unscopedCopyTagName(name).startsWith(LESSON_TAG_PREFIX);

/** A topological schedule with atomic lesson groups wherever their external blockers allow it.
 * If contraction would create a cycle, emit a ready prefix and leave the rest for after the
 * outside blocker. Overlapping tags remain separate lessons; coverage is claimed by section,
 * not by lesson, so a Node may be taught in more than one group.
 */
export function teachingPath(graph: TeachingGraph, targets: readonly NodeId[]): MissionPath {
  const stable: NodeId[] = [];
  const cones = new Map<NodeId, readonly NodeId[]>();
  const cone = (id: NodeId) => {
    let held = cones.get(id);
    if (held === undefined) {
      const result = route(graph, id);
      held = result.kind === "found" ? result.nodes.map(({ id }) => id) : [];
      cones.set(id, held);
    }
    return held;
  };
  for (const target of targets) for (const id of cone(target)) if (!stable.includes(id)) stable.push(id);
  const rank = new Map(stable.map((id, index) => [id, index]));
  const dependents = dependentCones(graph);
  const priority = new Map(stable.map((id) => [id, nodePriority(graph, id)]));
  const importance = new Map(stable.map((id) => [id, dependents(id).filter((node) => rank.has(node)).length]));
  const compare = (a: NodeId, b: NodeId) =>
    (priority.get(b) ?? 0) - (priority.get(a) ?? 0) ||
    (importance.get(b) ?? 0) - (importance.get(a) ?? 0) ||
    (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
  const prerequisites = new Map<NodeId, NodeId[]>(stable.map((id) => [id, []]));
  for (const edge of graph.edges) prerequisites.get(edge.to)?.push(edge.from);
  const targetSet = new Set(targets);
  const milestones = stable.filter((id) => targetSet.has(id) || pathMilestone(graph, id));
  const pendingMilestones = new Set(milestones);
  const orderedMilestones: NodeId[] = [];
  while (pendingMilestones.size) {
    const ready = [...pendingMilestones].filter((id) =>
      cone(id).every((prerequisite) => prerequisite === id || !pendingMilestones.has(prerequisite)),
    );
    // Targets are the final milestones unless another target depends on them. Independent
    // sections follow the Mission's target order; independent non-target milestones use priority.
    ready.sort(
      (a, b) =>
        Number(targetSet.has(a)) - Number(targetSet.has(b)) ||
        (targetSet.has(a) && targetSet.has(b) ? (rank.get(a) ?? 0) - (rank.get(b) ?? 0) : compare(a, b)),
    );
    const next = ready[0];
    if (next === undefined) throw new Error("Milestone dependency cycle");
    pendingMilestones.delete(next);
    orderedMilestones.push(next);
  }
  const milestoneSet = new Set(milestones);
  const groups = graph.tags
    .filter((tag) => isLessonTag(tag.name))
    .sort(({ name: a }, { name: b }) => a.localeCompare(b) || (a < b ? -1 : Number(a > b)));
  const warnings = new Map<string, MissionPath["warnings"][number]>();
  const warn = (name: string, nodes: readonly NodeId[]) => {
    warnings.set(name, {
      kind: "lesson-split",
      name: unscopedCopyTagName(name).slice(LESSON_TAG_PREFIX.length),
      nodes,
    });
  };
  const claimed = new Set<NodeId>();
  const sections: { milestone: NodeId; lessons: Lesson[] }[] = [];
  const sectionOf = new Map<NodeId, number>();
  for (const milestone of orderedMilestones) {
    const members = cone(milestone).filter((id) => !claimed.has(id));
    for (const id of members) {
      claimed.add(id);
      sectionOf.set(id, sections.length);
    }
    sections.push({ milestone, lessons: [] });
  }
  for (const group of groups) {
    const members = group.nodes.filter((id) => sectionOf.has(id));
    if (
      new Set(members.map((id) => sectionOf.get(id))).size > 1 ||
      (members.some((id) => milestoneSet.has(id)) && members.length > 1)
    )
      warn(group.name, members);
  }
  const emitted = new Set<NodeId>();
  for (const [index, section] of sections.entries()) {
    const members = stable.filter((id) => sectionOf.get(id) === index);
    const units: { name?: string; groupKey?: string; nodes: NodeId[] }[] = groups.flatMap((group) => {
      const nodes = group.nodes.filter((id) => sectionOf.get(id) === index && !milestoneSet.has(id));
      return nodes.length
        ? [
            {
              name: unscopedCopyTagName(group.name).slice(LESSON_TAG_PREFIX.length),
              groupKey: group.name,
              nodes: [...new Set(nodes)],
            },
          ]
        : [];
    });
    const grouped = new Set(units.flatMap(({ nodes }) => nodes));
    for (const id of members) if (!grouped.has(id)) units.push({ nodes: [id] });
    const readyPrefix = (unit: (typeof units)[number]) => {
      const remaining = new Set(unit.nodes);
      const local = new Set(emitted);
      const prefix: NodeId[] = [];
      while (remaining.size) {
        const next = [...remaining]
          .filter((id) => (prerequisites.get(id) ?? []).every((prerequisite) => local.has(prerequisite)))
          .sort(compare)[0];
        if (next === undefined) break;
        remaining.delete(next);
        local.add(next);
        prefix.push(next);
      }
      return prefix;
    };

    while (units.length) {
      const candidates = units.map((unit) => ({ unit, prefix: readyPrefix(unit) }));
      const whole = candidates.filter(({ unit, prefix }) => prefix.length === unit.nodes.length);
      const available = whole.length ? whole : candidates.filter(({ prefix }) => prefix.length);
      available.sort((a, b) => {
        const left = a.prefix[0],
          right = b.prefix[0];
        return left === undefined || right === undefined ? 0 : compare(left, right);
      });
      const chosen = available[0];
      if (chosen === undefined) throw new Error("Lesson dependency cycle");
      const { unit, prefix } = chosen;
      if (prefix.length !== unit.nodes.length && unit.groupKey !== undefined)
        warn(unit.groupKey, groups.find((tag) => tag.name === unit.groupKey)?.nodes ?? unit.nodes);
      section.lessons.push({
        kind: "lesson",
        numbered: true,
        ...(unit.name === undefined ? {} : { name: unit.name, tag: unit.name }),
        nodes: prefix,
      });
      for (const id of prefix) emitted.add(id);
      unit.nodes = unit.nodes.filter((id) => !prefix.includes(id));
      if (!unit.nodes.length) units.splice(units.indexOf(unit), 1);
    }
  }
  return { sections, warnings: [...warnings.values()] };
}

/** Numbered Lessons depend on the prerequisite cone and its authored milestones,
 * priorities and Lesson groups. Progress changes the future, not these sections. */
export async function readTeachingSections(
  view: NotebookGraphView,
  targets: readonly NodeId[],
): Promise<MissionPath["sections"]> {
  const reached = new Set(targets);
  const nodes: ResolvedGraph["nodes"][number][] = [];
  const edges: ResolvedGraph["edges"][number][] = [];
  for (const id of reached) {
    const node = await view.entity("nodes", id);
    if (!node) continue;
    nodes.push(node.value);
    for (const edge of await view.prerequisites(id)) {
      edges.push(edge);
      reached.add(edge.from);
    }
  }

  const members = new Map<string, NodeId[]>();
  const subjects = new Set<string>();
  for (const { id } of nodes) {
    subjects.add(metadataSubjectKey({ kind: "node", id }));
    for (const name of await view.tagsOfNode(id)) {
      subjects.add(metadataSubjectKey({ kind: "tag", name }));
      const group = members.get(name);
      if (group) group.push(id);
      else members.set(name, [id]);
    }
  }
  const ids = new Set<string>();
  for (const key of subjects) for (const id of await view.candidates("setsBySubject", key)) ids.add(id);
  const metadataSets: ResolvedGraph["metadataSets"][number][] = [];
  const metadataProperties: ResolvedGraph["provenance"]["metadataProperties"][number][] = [];
  for (const id of ids) {
    const entry = await view.entity("metadataSets", id);
    if (!entry) continue;
    metadataSets.push(entry.value);
    if (entry.propertyChains) metadataProperties.push([entry.value.id, entry.propertyChains]);
  }
  const graph: TeachingGraph = {
    nodes,
    edges,
    patchOrder: await view.patchOrder(),
    metadataSets: metadataSets.sort((a, b) => a.id.localeCompare(b.id)),
    tags: [...members].map(([name, nodes]) => ({
      name,
      nodes,
      authority: "patch",
      edges: [],
      metadataSets: [],
    })),
    provenance: { metadataProperties },
  };
  return teachingPath(graph, targets).sections;
}

/** The syllabus stays addressable as progress changes; only the future is upcoming. */
export function pathDefault(context: PathContext): MissionFuture {
  const { graph, targets, projection, retired } = context;
  const validity = projection.validUntil === undefined ? {} : { validUntil: projection.validUntil };
  const path = teachingPath(graph, retired?.outcome === "abandoned" ? [] : (targets ?? []));
  if (retired || targets === undefined) return { ...path, ...validity, future: [] };

  const lessons = path.sections.flatMap((section) => section.lessons);
  const scope = [...new Set(lessons.flatMap((lesson) => lesson.nodes))];
  const progress = progressDefault(graph, projection, scope);
  // The only section of an ordinary Mission is its goal, not a placement before later work.
  const first = path.sections[0];
  const zeroBased =
    path.sections.length > 1 &&
    first?.lessons.every(
      ({ numbered, nodes }) =>
        !numbered || nodes.includes(first.milestone) || nodes.every((id) => progress[id]?.claimed),
    );
  return {
    ...path,
    ...validity,
    ...(zeroBased ? { zeroBased: true } : {}),
    future: lessons.filter((lesson) => !lesson.numbered || lesson.nodes.some((id) => progress[id]?.status === "open")),
  };
}

export function suggestDefault({ future, checkIn, activeToday, dueCards }: SuggestContext): Suggestion | undefined {
  if (checkIn) return { kind: "check-in" };
  if (future.future.length === 0) return undefined;
  if (activeToday) return { kind: "chat" };
  if (dueCards > 0) return { kind: "cards", count: dueCards };
  return { kind: "chat" };
}

export function preparePathDefault(inputs: PathInputs, _state?: DefaultState) {
  return (selection: PathSelection): MissionFuture => pathDefault({ ...inputs, ...selection });
}
