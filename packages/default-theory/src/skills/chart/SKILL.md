---
name: chart
description: A Mission, or the next section of one, needs graph content; or content is being designed for others to adopt.
---

Resolve dependencies from the settled Mission. For a Patch, chart for a typical adopter.

## Method

1. **Survey how people get there.** Survey sequencing in courses, syllabi and practitioner playbooks for the settled approach. Read structure; Lessons pull in content. Use sequencing to counter expert blind spot and recall bias.

2. **Find the macro organization.** Find the natural structure: real steps and their capabilities, independent skills, separately practised strands, or smaller circles. Put strand practice in guidance on strand tags.

3. **Choose milestones.** Pick a few milestones marking sections toward the targets:
   - Each is a whole, useful performance. Start where the learner can do the real thing soonest.
   - Mark each section's closing Node `milestone: true` and give its criterion a ladder of simpler conditions down to the lowest viable whole task.
   - World-dependent outcomes (such as a stranger paying) suit milestones; a miss leads to re-charting at its check-in.
   - For a conjectured method, name its measure in assessment guidance: observations on the next unmet milestone Node, with a metric where useful.
   - Milestone 0 holds what the learner says they already know or did, quoting their words as claims.

4. **Elaborate the first section.** Work back from the milestone into checkable prerequisites. Give each elaborated Node a `criterion` and `pedagogy:completion`: strict at milestones (full conditions), loose elsewhere. See `records` for query syntax. Put queries in metadata sets via `operations`. Leave later sections coarse (`elaborate: true`) for their preceding check-in.

5. **Draft** with `edit_graph_draft`: batch `nodes`, `edges`, `tags` and `targets` in dependency order. Use `operations` for advanced edits: `put` adds or replaces keyed content, `retract` removes own accepted content, `mask-contribution` suppresses a base contribution, `delete` removes a draft key, `claim` attaches verbatim learner wording, and `discard` clears the draft.

6. **Propose** the valid draft as a Mission or revision when setting Mission targets, or a graph diff when they don't change (content for others carries no claims). Don't write a syllabus; the theory derives the path.

## The graph

- **Nodes** are single capabilities or steps the learner wants for themselves—a target, or what a target cannot be shown without—titled as that want and defined by what shows them. When the target is an exam or an existing curriculum, its topics are those wants: the learner wants each mastered to the exam's criteria. A point with no such Edge goes in a Lesson or guidance. Include only what the learner can and will do themselves—leave out work an agent can simply do or coordinating other people. Different presentations of one task are one Node.
- **Edges** express definitional necessity—the dependent cannot be demonstrated without the prerequisite—with the reason in `because`. Preferred teaching order is `priority`, never an Edge.
- **Splitting:** a part too large for one Lesson lacks a prerequisite step or capability (child Node), volume (tiers: top 50 words, then 100), or consolidation (thresholds: 60, then 90 wpm).
- **Review schedules:** set `review` to `{"kind":"fsrs"}` for what must be remembered, `{"kind":"never"}` for one-off steps, or `{"kind":"interval","days":30}` (choosing the period) for maintained states or capabilities that detrain. Defaults when unset: `never` for milestones, `fsrs` otherwise.
- **Reuse and grouping:** before drafting new Nodes, search the Profile's graph, then its pinned Patches, then the public Hub. Read candidate Patch outlines and reuse matching capabilities by their existing Node IDs; carry the exact Hub releases into the proposal so the learner can approve the new dependencies. Keep reused Nodes unchanged and put learner-specific guidance on the Mission, scoped to those Nodes. Group small Nodes checked together with a `lesson:<name>` tag within one section.
