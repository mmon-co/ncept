import {
  isPatchSkillEntries,
  isPatchToolEntries,
  PEDAGOGY_SKILLS_PROPERTY,
  PEDAGOGY_TOOLS_PROPERTY,
} from "./capabilities.js";
import { isGuidanceEntries, GUIDANCE_PROPERTIES, relocateGuidance } from "./guidance.js";
import { relocateReferenceMeta } from "./references.js";
import {
  materialKey,
  type BaseQuery,
  type BaseRef,
  type BaseTake,
  type EdgeId,
  type EntityMapping,
  type ExactContributionMask,
  type MetadataSetId,
  type NodeId,
  type ReifiedEntityMapping,
  type ResolvedGraph,
  type SemanticDelta,
  type SemanticOperation,
} from "./model.js";

import { NO_NODE_ALIASES, storedNodeLookup, type NodeAliases } from "./node-aliases.js";

export type PatchInstanceId = `instance-${string}`;
export interface PatchCopy {
  readonly instanceId: PatchInstanceId;
  readonly delta: SemanticDelta;
  readonly entities: ReifiedEntityMapping;
  readonly tags: readonly EntityMapping<string>[];
}

/** Readable tag names never replace the complete tag's group identity. */
export function unscopedCopyTagName(name: string): string {
  return name.replace(/^(?:instance-[^:]+:)+/, "");
}

/** Namespace the typed identities in a flattened capture. */
export function namespaceCapture(graph: ResolvedGraph, delta: SemanticDelta, instanceId: PatchInstanceId): PatchCopy {
  const suffix = instanceId.slice("instance-".length);
  const node = (id: NodeId): NodeId => `node-${suffix}-${id.slice("node-".length)}`;
  const edge = (id: EdgeId): EdgeId => `edge-${suffix}-${id.slice("edge-".length)}`;
  const metadata = (id: MetadataSetId): MetadataSetId => `metadata-${suffix}-${id.slice("metadata-".length)}`;
  const materialId = (id: string) => `${instanceId}:${id}`;
  const tagNames = new Map<string, string>();
  const tagName = (name: string) => {
    const target = `${instanceId}:${name}`;
    tagNames.set(name, target);
    return target;
  };
  const entities: ReifiedEntityMapping = {
    nodes: graph.nodes.map(({ id }) => ({ source: id, target: node(id) })),
    edges: graph.edges.map(({ id }) => ({ source: id, target: edge(id) })),
    metadataSets: graph.metadataSets.map(({ id }) => ({ source: id, target: metadata(id) })),
    materials: graph.materials.map((material) => ({
      source: materialKey(material),
      target: materialKey({ ...material, id: materialId(material.id) }),
    })),
  };
  const materialTargets = new Map(entities.materials.map(({ source, target }) => [source, target]));
  const operations = relocateOperations(delta, node, { edge, metadata, materialId, tagName, materialTargets });
  operations.push({
    kind: "define-tag",
    tag: {
      name: instanceId,
      nodes: entities.nodes.map(({ target }) => target),
      edges: entities.edges.map(({ target }) => target),
      metadataSets: entities.metadataSets.map(({ target }) => target),
    },
  });
  return {
    instanceId,
    delta: { operations },
    entities,
    tags: [...tagNames].map(([source, target]) => ({ source, target })),
  };
}

const identity = <T>(value: T) => value;

/** Translate only the explicit Node operands of a take; tag names have their own scope. */
export function relocateBaseTake(take: BaseTake, node: (id: NodeId) => NodeId): BaseTake {
  function query(term: BaseQuery): BaseQuery {
    if ("nodes" in term) return { nodes: term.nodes.map(node) };
    if ("cone" in term) return { cone: { targets: term.cone.targets.map(node) } };
    if ("dependents" in term) {
      const [first, ...rest] = term.dependents.targets;
      return { dependents: { targets: [node(first), ...rest.map(node)] } };
    }
    if ("difference" in term) return { difference: [query(term.difference[0]), query(term.difference[1])] };
    if ("union" in term) {
      const [first, second, ...rest] = term.union;
      return { union: [query(first), query(second), ...rest.map(query)] };
    }
    if ("intersection" in term) {
      const [first, second, ...rest] = term.intersection;
      return { intersection: [query(first), query(second), ...rest.map(query)] };
    }
    return term;
  }
  if (take === "needed") return take;
  if (take.kind === "only") return { ...take, nodes: take.nodes.map(node) };
  return take.include === undefined ? take : { ...take, include: query(take.include) };
}

/** Base exports select in stored IDs before the reading applies aliases. */
export function notebookTakeOperands(aliases: NodeAliases) {
  const node = storedNodeLookup(aliases);
  const mask = (mask: ExactContributionMask): ExactContributionMask =>
    aliases.size && mask.entity.kind === "node"
      ? { ...mask, entity: { ...mask.entity, id: node(mask.entity.id) } }
      : mask;
  return {
    mask,
    take: (take: BaseTake) => (aliases.size ? relocateBaseTake(take, node) : take),
    demand: (operations: readonly SemanticOperation[]) =>
      aliases.size
        ? operations.map((op) =>
            op.kind === "mask-contribution" ? { ...op, mask: mask(op.mask) } : relocateOperation(op, node),
          )
        : operations,
  };
}

export function effectiveNotebookBases(bases: readonly BaseRef[], aliases = NO_NODE_ALIASES): readonly BaseRef[] {
  if (!aliases.size) return bases;
  const { take } = notebookTakeOperands(aliases);
  return bases.map((base) => {
    const effective = base.take === undefined ? undefined : take(base.take);
    return effective === base.take ? base : { ...base, take: effective };
  });
}

/** Reuse the typed reference rewrite for an instance copy or a Node-only capture relocation. */
export function relocateOperations(
  delta: SemanticDelta,
  node: (id: NodeId) => NodeId,
  options?: Relocation,
): SemanticOperation[] {
  return delta.operations.map((op) => relocateOperation(op, node, options));
}

interface Relocation {
  edge?: (id: EdgeId) => EdgeId;
  metadata?: (id: MetadataSetId) => MetadataSetId;
  materialId?: (id: string) => string;
  tagName?: (name: string) => string;
  materialTargets?: ReadonlyMap<string, string>;
}

export function relocateOperation(
  operation: SemanticOperation,
  node: (id: NodeId) => NodeId,
  {
    edge = identity<EdgeId>,
    metadata = identity<MetadataSetId>,
    materialId = identity<string>,
    tagName = identity<string>,
    materialTargets,
  }: Relocation = {},
): SemanticOperation {
  switch (operation.kind) {
    case "add-node":
      return { kind: operation.kind, node: { ...operation.node, id: node(operation.node.id) } };
    case "add-edge":
      return {
        kind: operation.kind,
        edge: {
          ...operation.edge,
          id: edge(operation.edge.id),
          from: node(operation.edge.from),
          to: node(operation.edge.to),
        },
      };
    case "add-material":
    case "edit-material":
      return {
        kind: operation.kind,
        material: {
          ...operation.material,
          id: materialId(operation.material.id),
          about: operation.material.about.map(node),
          meta: relocateReferenceMeta(operation.material, node),
          ...(operation.material.dependsOn && {
            dependsOn: operation.material.dependsOn.map((ref) => {
              const target = materialTargets?.get(materialKey(ref));
              if (target === undefined) return ref;
              const [playground, id]: [string, string] = JSON.parse(target);
              return { playground, id };
            }),
          }),
        },
      };
    case "add-metadata-set": {
      const set = operation.metadataSet;
      const skills = set.properties[PEDAGOGY_SKILLS_PROPERTY];
      const tools = set.properties[PEDAGOGY_TOOLS_PROPERTY];
      const relocateNodes = <T extends { readonly nodes?: readonly NodeId[] }>(entry: T): T => ({
        ...entry,
        ...(entry.nodes === undefined ? {} : { nodes: entry.nodes.map(node) }),
      });
      return {
        kind: operation.kind,
        metadataSet: {
          ...set,
          id: metadata(set.id),
          subjects: set.subjects.map((subject) =>
            subject.kind === "tag"
              ? { ...subject, name: tagName(subject.name) }
              : subject.kind === "node"
                ? { ...subject, id: node(subject.id) }
                : { ...subject, id: edge(subject.id) },
          ),
          properties: {
            ...set.properties,
            ...(isPatchSkillEntries(skills)
              ? { [PEDAGOGY_SKILLS_PROPERTY]: skills.map((entry) => ({ ...relocateNodes(entry) })) }
              : {}),
            ...(isPatchToolEntries(tools)
              ? {
                  [PEDAGOGY_TOOLS_PROPERTY]: tools.map((entry) => ({
                    ...relocateNodes(entry),
                    applet: materialId(entry.applet),
                  })),
                }
              : {}),
            ...Object.fromEntries(
              GUIDANCE_PROPERTIES.flatMap((property) => {
                const guidance = set.properties[property];
                return isGuidanceEntries(guidance) ? [[property, relocateGuidance(guidance, node, tagName)]] : [];
              }),
            ),
          },
        },
      };
    }
    case "define-tag":
      return {
        kind: operation.kind,
        tag: {
          name: tagName(operation.tag.name),
          nodes: operation.tag.nodes.map(node),
          edges: operation.tag.edges.map(edge),
          metadataSets: operation.tag.metadataSets.map(metadata),
        },
      };
    default:
      // Exact masks refer to the source operation, whose identity is immutable.
      return operation;
  }
}
