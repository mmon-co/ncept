import {
  readEmptyTake,
  readStaticContributions,
  readIncludeNodes,
  readLatentEntity,
  readLatentIndex,
  type BaseResolutionReader,
  type StoredBaseTake,
  type BaseEntityKind,
  type BaseEntityEntry,
} from "./base-resolution.js";
import {
  materialKey,
  contributionKey,
  type BaseQuery,
  type SemanticOperation,
  type ExactContributionMask,
  type MetadataSubject,
  type NodeId,
  type EdgeId,
  type MetadataSetId,
} from "./model.js";
import { combineIds } from "./select.js";
import { metadataSubjectKey } from "./metadata.js";

type Contribution = BaseEntityEntry["contributions"][number];
const keyOf = (c: Contribution) => contributionKey(c.provenance.patch, c.provenance.operationIndex);

function merge(row: BaseEntityEntry, c: Contribution) {
  const key = keyOf(c),
    prior = row.contributions.find((p) => keyOf(p) === key);
  if (!prior) {
    row.contributions.push({ ...c });
    return;
  }
  const a = prior.operation,
    b = c.operation;
  const target = row.targets.find((t) => contributionKey(t.provenance.patch, t.provenance.operationIndex) === key);
  if (a.kind === "add-metadata-set" && b.kind === a.kind && target?.subjects) {
    const keep = new Set([...a.metadataSet.subjects, ...b.metadataSet.subjects].map(metadataSubjectKey));
    prior.operation = {
      ...a,
      metadataSet: { ...a.metadataSet, subjects: target.subjects.filter((s) => keep.has(metadataSubjectKey(s))) },
    };
    const inherited = new Map(
      [...(prior.inheritedSubjects ?? []), ...(c.inheritedSubjects ?? [])].map((pair) => [
        contributionKey(pair[0].patch, pair[0].operationIndex),
        pair,
      ]),
    );
    if (inherited.size) prior.inheritedSubjects = [...inherited.values()];
  } else if (a.kind === "define-tag" && b.kind === a.kind) {
    const union = <T>(x: readonly T[], y: readonly T[]) => [...new Set([...x, ...y])];
    prior.operation = {
      ...a,
      tag: {
        ...a.tag,
        nodes: union(a.tag.nodes, b.tag.nodes),
        edges: union(a.tag.edges, b.tag.edges),
        metadataSets: union(a.tag.metadataSets, b.tag.metadataSets),
      },
    };
  } else if ((a.kind === "add-material" || a.kind === "edit-material") && b.kind === a.kind && target?.about) {
    const keep = new Set([...a.material.about, ...b.material.about]);
    prior.operation = { ...a, material: { ...a.material, about: target.about.filter((n) => keep.has(n)) } };
  }
}

type Change = (kind: BaseEntityKind, id: string) => Promise<BaseEntityEntry>;

export async function applyTakes(
  reader: BaseResolutionReader,
  takes: readonly StoredBaseTake[],
  operations: readonly SemanticOperation[],
  masks: readonly ExactContributionMask[],
  changed: Change,
) {
  const masked = new Set(
    masks.filter((m) => m.entity.kind === "edge").map((m) => contributionKey(m.source, m.operationIndex)),
  );
  const reevaluate = new Set<number>();
  for (const { baseIndex: i, maskSensitive } of takes) {
    if (!maskSensitive) continue;
    for (const { entity } of masks) {
      if (entity.kind !== "edge") continue;
      const e = await readLatentEntity(reader, i, "edges", entity.id);
      const link =
        e && (await readLatentEntity(reader, i, "nodes", e.to))?.incomingEdges.find((l) => l.id === entity.id);
      if (link && link.provenance.every((k) => masked.has(k))) {
        reevaluate.add(i);
        break;
      }
    }
  }
  // A union of projections cannot be subtracted from. Keep each sensitive path
  // separate until its membership is final, then join just the rows that changed.
  if (reevaluate.size) {
    const sensitive = takes.filter((t) => t.maskSensitive);
    const paths = new Map<number, Map<BaseEntityEntry, BaseEntityEntry>>();
    const touched = new Set<BaseEntityEntry>();
    for (const t of sensitive) {
      const local = new Map<BaseEntityEntry, BaseEntityEntry>();
      paths.set(t.baseIndex, local);
      await projectTake(reader, t, operations, masked, reevaluate.has(t.baseIndex), async (kind, id) => {
        const row = await changed(kind, id);
        touched.add(row);
        let r = local.get(row);
        if (!r)
          local.set(row, (r = { ...row, contributions: (await readEmptyTake(reader, t.baseIndex, kind, id)) ?? [] }));
        return r;
      });
    }
    for (const r of touched) {
      r.contributions = (await readStaticContributions(reader, r.kind, r.id)) ?? [...r.contributions];
      for (const t of sensitive)
        for (const c of paths.get(t.baseIndex)?.get(r)?.contributions ??
          (await readEmptyTake(reader, t.baseIndex, r.kind, r.id)) ??
          [])
          merge(r, c);
    }
  }
  for (const t of takes)
    if (!reevaluate.size || !t.maskSensitive) await projectTake(reader, t, operations, masked, false, changed);
}

async function deltaDemand(
  reader: BaseResolutionReader,
  i: number,
  operations: readonly SemanticOperation[],
  only: boolean,
) {
  const seeds = new Set<NodeId>(),
    materials = new Set<string>(),
    tags = new Set<string>();
  async function seedEdge(id: EdgeId) {
    const e = await readLatentEntity(reader, i, "edges", id);
    if (e) {
      seeds.add(e.from);
      seeds.add(e.to);
    }
  }
  async function seedSubjects(subjects: readonly MetadataSubject[]) {
    for (const s of subjects) {
      if (s.kind === "node") seeds.add(s.id);
      else if (s.kind === "edge") await seedEdge(s.id);
      else {
        const tag = await readLatentEntity(reader, i, "tags", s.name);
        if (tag) {
          tags.add(s.name);
          for (const n of tag.fragmentNodes) seeds.add(n);
        }
      }
    }
  }
  for (const op of operations) {
    if (op.kind === "edit-material") materials.add(materialKey(op.material));
    if (op.kind === "edit-material" || op.kind === "add-material") {
      for (const d of op.material.dependsOn ?? []) materials.add(materialKey(d));
      if (!only) for (const n of op.material.about) seeds.add(n);
    }
    if (only) continue;
    if (op.kind === "add-edge") {
      seeds.add(op.edge.from);
      seeds.add(op.edge.to);
    }
    if (op.kind === "add-metadata-set") await seedSubjects(op.metadataSet.subjects);
    if (op.kind === "define-tag") {
      for (const n of op.tag.nodes) seeds.add(n);
      for (const e of op.tag.edges) await seedEdge(e);
      for (const id of op.tag.metadataSets)
        await seedSubjects((await readLatentEntity(reader, i, "metadataSets", id))?.subjects ?? []);
    }
  }
  return { seeds, materials, tags };
}

/** Does the delta itself take anything on this path, independent of its explicit include? */
export async function hasDeltaDemand(
  reader: BaseResolutionReader,
  i: number,
  operations: readonly SemanticOperation[],
) {
  const { seeds, materials, tags } = await deltaDemand(reader, i, operations, false);
  if (tags.size) return true;
  for (const id of seeds) if (await readLatentEntity(reader, i, "nodes", id)) return true;
  for (const id of materials) if (await readLatentEntity(reader, i, "materials", id)) return true;
  return false;
}

async function projectTake(
  reader: BaseResolutionReader,
  { baseIndex: i, base }: StoredBaseTake,
  operations: readonly SemanticOperation[],
  masked: Set<string>,
  reevaluate: boolean,
  changed: Change,
) {
  const take = base.take;
  if (!take) return;
  const only = typeof take === "object" && take.kind === "only" && take;
  const include = typeof take === "object" && take.kind === "needed" && take.include;
  const { materials, seeds, tags } = await deltaDemand(reader, i, operations, !!only);
  const nodes = new Set<NodeId>(),
    edges = new Set<EdgeId>(),
    sets = new Set<string>();
  const node = (id: NodeId) => readLatentEntity(reader, i, "nodes", id);
  const edge = (id: EdgeId) => readLatentEntity(reader, i, "edges", id);
  async function query(q: BaseQuery): Promise<{ nodes: Set<NodeId>; tags: Set<string> }> {
    const result = { nodes: new Set<NodeId>(), tags: new Set<string>() };
    if ("nodes" in q) result.nodes = new Set(q.nodes);
    else if ("tag" in q) {
      const t = await readLatentEntity(reader, i, "tags", q.tag);
      result.nodes = new Set(t?.fragmentNodes);
      result.tags = new Set(t?.fragmentTags);
    } else if ("cone" in q || "dependents" in q) {
      result.nodes = new Set("cone" in q ? q.cone.targets : q.dependents.targets);
      for (const id of result.nodes) {
        const n = await node(id);
        for (const l of ("cone" in q ? n?.incomingEdges : n?.outgoingEdges) ?? [])
          if (l.provenance.some((k) => !masked.has(k))) result.nodes.add("from" in l ? l.from : l.to);
      }
    } else {
      const [first, ...rest] = "union" in q ? q.union : "intersection" in q ? q.intersection : q.difference;
      const a = await query(first);
      for (const sub of rest) {
        const b = await query(sub);
        const operation = "union" in q ? "union" : "intersection" in q ? "intersection" : "difference";
        combineIds(a.nodes, b.nodes, operation);
        combineIds(a.tags, b.tags, operation);
      }
      return a;
    }
    return result;
  }
  const inc = reevaluate && include ? await query(include) : undefined;
  const hasNode = async (id: NodeId) =>
    only
      ? only.nodes.includes(id)
      : nodes.has(id) || (inc ? inc.nodes.has(id) : !!(include && (await node(id))?.inInclude));
  const hasEdge = async (id: EdgeId) => {
    if (!inc) return edges.has(id) || !!(include && (await edge(id))?.inInclude);
    const e = await edge(id);
    return !!e && (await hasNode(e.from)) && (await hasNode(e.to));
  };
  const extraRoots = new Set(materials);
  async function updateMember(
    kind: "nodes" | "edges" | "metadataSets",
    id: NodeId | EdgeId | MetadataSetId,
    keep: boolean,
  ) {
    for (const { tagName, provenance: p } of await readLatentIndex(
      reader,
      i,
      "latentDefineTagsByMember",
      kind + "\0" + id,
    )) {
      const r = await changed("tags", tagName);
      const c = r.contributions.find((c) => keyOf(c) === contributionKey(p.patch, p.operationIndex));
      if (c?.operation.kind !== "define-tag") throw new Error("Missing stored tag definition");
      const tag = c.operation.tag;
      c.operation = {
        ...c.operation,
        tag: { ...tag, [kind]: keep ? [...new Set<string>([...tag[kind], id])] : tag[kind].filter((x) => x !== id) },
      };
    }
  }
  for (const id of seeds) {
    const n = await node(id);
    if (!n) continue;
    if (!n.inInclude || inc) nodes.add(id);
    for (const l of n.incomingEdges) if (l.provenance.some((k) => !masked.has(k))) seeds.add(l.from);
  }
  const old = inc && new Set(await readIncludeNodes(reader, i));
  const changedNodes = old
    ? new Set([...old, ...inc.nodes, ...nodes].filter((id) => old.has(id) !== (inc.nodes.has(id) || nodes.has(id))))
    : nodes;
  const affectedTags = new Set(tags);
  for (const id of changedNodes) {
    const n = await node(id);
    if (!n) continue;
    const keep = await hasNode(id),
      r = await changed("nodes", id);
    if (keep) for (const c of n.contributions) merge(r, c);
    else r.contributions = [];
    for (const l of n.incomingEdges) if ((await hasNode(l.from)) || old?.has(l.from)) edges.add(l.id);
    for (const l of n.outgoingEdges ?? []) if ((await hasNode(l.to)) || old?.has(l.to)) edges.add(l.id);
    for (const m of await readLatentIndex(reader, i, "latentMaterialsByAbout", id)) materials.add(m);
    for (const t of await readLatentIndex(reader, i, "latentTagsByNode", id)) affectedTags.add(t);
    for (const s of await readLatentIndex(reader, i, "latentSetsBySubject", "node\0" + id)) sets.add(s);
    await updateMember("nodes", id, keep);
  }
  for (const id of edges) {
    const e = await edge(id),
      keep = await hasEdge(id),
      r = await changed("edges", id);
    if (keep) for (const c of e?.contributions ?? []) merge(r, c);
    else r.contributions = [];
    for (const t of await readLatentIndex(reader, i, "latentTagsByEdge", id)) affectedTags.add(t);
    for (const s of await readLatentIndex(reader, i, "latentSetsBySubject", "edge\0" + id)) sets.add(s);
    await updateMember("edges", id, keep);
  }
  async function hasTag(name: string) {
    if (tags.has(name) || inc?.tags.has(name)) return true;
    if (!inc && affectedTags.has(name)) return true;
    const t = await readLatentEntity(reader, i, "tags", name);
    if (!inc) return !!(include && t?.inInclude);
    for (const n of t?.nodes ?? []) if (await hasNode(n)) return true;
    for (const e of t?.edges ?? []) if (await hasEdge(e)) return true;
    return false;
  }
  for (const name of affectedTags)
    for (const s of await readLatentIndex(reader, i, "latentSetsBySubject", "tag\0" + name)) sets.add(s);
  for (const id of sets) {
    const s = await readLatentEntity(reader, i, "metadataSets", id);
    if (!s) continue;
    const subjects = new Set<string>();
    for (const sub of s.subjects) {
      const keep =
        sub.kind === "node"
          ? await hasNode(sub.id)
          : sub.kind === "edge"
            ? await hasEdge(sub.id)
            : await hasTag(sub.name);
      if (keep) subjects.add(metadataSubjectKey(sub));
    }
    const r = await changed("metadataSets", id);
    if (inc) r.contributions = [];
    for (const c of s.contributions) {
      const op = c.operation;
      if (op.kind !== "add-metadata-set") continue;
      if (subjects.size)
        merge(r, {
          ...c,
          operation: {
            ...op,
            metadataSet: {
              ...op.metadataSet,
              subjects: op.metadataSet.subjects.filter((v) => subjects.has(metadataSubjectKey(v))),
            },
          },
        });
      await updateMember("metadataSets", op.metadataSet.id, !!subjects.size);
    }
  }
  async function retained(id: string) {
    const parents = new Set([id]);
    for (const key of parents) {
      if (extraRoots.has(key)) return true;
      const m = await readLatentEntity(reader, i, "materials", key);
      for (const n of m?.about ?? []) if (await hasNode(n)) return true;
      for (const parent of await readLatentIndex(reader, i, "latentMaterialsByDependency", key)) parents.add(parent);
    }
    return false;
  }
  for (const id of materials) {
    const m = await readLatentEntity(reader, i, "materials", id);
    if (!m) continue;
    for (const d of m.dependsOn) materials.add(materialKey(d));
    const r = await changed("materials", id);
    if (inc) {
      r.contributions = [];
      if (!(await retained(id))) continue;
    }
    for (const c of m.contributions) {
      const op = c.operation;
      if (op.kind !== "add-material" && op.kind !== "edit-material") {
        merge(r, c);
        continue;
      }
      const about: NodeId[] = [];
      for (const n of op.material.about) if (await hasNode(n)) about.push(n);
      merge(r, { ...c, operation: { ...op, material: { ...op.material, about } } });
    }
  }
}
