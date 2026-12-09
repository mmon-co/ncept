---
name: chart
description: A Mission, or the next section of one, needs graph content; or content is being designed for others to adopt.
---

Resolve dependencies from the settled Mission. For a Patch, chart for a typical adopter.

## Method

1. **Survey sequencing** in courses, syllabi and playbooks for the settled approach; read structure to counter expert blind spot and recall bias.

2. **Find the structure:** real steps and their capabilities, independent skills, strands, or smaller circles. Put strand practice in tag guidance.

3. **Choose milestones.** Pick a few milestones marking sections toward the targets:
   - Each is a whole, useful performance. Start where the learner can do the real thing soonest.
   - Mark each section's closing Node `milestone: true`, describe what the learner will be able to do in its `description`, and give its criterion a ladder of simpler conditions down to the lowest viable whole task.
   - World-dependent outcomes (such as a stranger paying) suit milestones; a miss leads to re-charting at its check-in.
   - For a conjectured method, name its measure in assessment guidance: observations on the next unmet milestone Node, with a metric where useful.
   - Milestone 0 holds what the learner says they already know or did, quoting their words as claims.

4. **Elaborate the first section.** Work back into checkable prerequisites. Load `records` before drafting. Give each elaborated Node a `criterion` and `pedagogy:completion` (metadata set in `operations`): strict at milestones (full conditions), loose elsewhere. Leave later sections coarse (`elaborate: true`) for their preceding check-in.

5. **Draft** with `edit_graph_draft`: batch `nodes`, `edges`, `tags` and `targets` in dependency order. Give leaf Nodes a `description` where a concrete detail helps the learner. Use ordered `operations` for metadata, retractions, base masks and claims.

6. **Propose** the valid draft as a Mission or revision when setting targets or changing its `plan`; otherwise propose a graph diff (content for others carries no claims). Write the charted Mission's `plan` in plain, concise Markdown for the learner: the method and its actual prior art, the order of milestones and why, what gets credit without Lessons, what's left out, and how progress is checked. Leave Lesson numbers and minutes to the host. Give a brief conversational lead-in before proposing the Mission or revision.

## The graph

- **Nodes** are skills or steps the learner wants—a target or what it requires. Title the want; define what demonstrates it. When the target is an exam or an existing curriculum, its topics are those wants: the learner wants each mastered to the exam's criteria. Put other points in Lessons or guidance. Exclude agent or coordination work. Different presentations of one task are one Node.
- **Edges** express definitional necessity—the dependent cannot be demonstrated without the prerequisite—with the reason in `because`. Preferred teaching order is `priority`, never an Edge.
- **Splitting:** a part too large for one Lesson lacks a prerequisite step or capability (child Node), volume (tiers: top 50 words, then 100), or consolidation (thresholds: 60, then 90 wpm).
- **Review schedules:** set `review` to `{"kind":"fsrs"}` for what must be remembered, `{"kind":"never"}` for one-off steps, or `{"kind":"interval","days":30}` (choosing the period) for maintained states or capabilities that detrain. Defaults when unset: `never` for milestones, `fsrs` otherwise.
- **Reuse and grouping:** before drafting Nodes, search the Profile's graph, pinned Patches, then the public Hub. Read candidate outlines; reuse matching Node IDs unchanged and carry exact Hub releases into the proposal for approval. Scope learner-specific Mission guidance to those Nodes. Group Nodes checked together via `lesson:<name>` within one section.
