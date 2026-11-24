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
   - Mark each section's closing Node `pedagogy:milestone: true` and give its criterion a ladder of simpler conditions down to the lowest viable whole task.
   - World-dependent outcomes (such as a stranger paying) suit milestones; a miss leads to re-charting at its check-in.
   - For a self-charted Mission, name its measure in assessment guidance: observations on the next unmet milestone Node, with a metric where useful. In teaching guidance, state the method, its source and what on the measure counts against it. An adopted Patch carries its author's method without a conjecture.
   - Milestone 0 holds what the learner says they already know or did, quoting their words as claims.

4. **Elaborate the first section.** Work back from the milestone into checkable prerequisites. Give every elaborated Node `pedagogy:criterion` and `pedagogy:completion`: strict at milestones (full conditions), loose at other Nodes. Load `records` for query syntax before drafting. Leave later sections coarse with `pedagogy:elaborate: true` for their preceding check-in.

5. **Propose** the draft as a revision setting the Mission's targets, or as a graph diff when targets don't change (content for others carries no claims). Don't write a syllabus; the theory derives the path.

## The graph

- **Nodes** are single observable capabilities or steps, defined by what shows them. Include only what the learner can and will do themselves—leave out work an agent can simply do or coordinating other people. Different presentations of one task are one Node.
- **Edges** express definitional necessity—the dependent cannot be demonstrated without the prerequisite—with the reason in `pedagogy:because`. Preferred teaching order is `pedagogy:priority`, never an Edge.
- **Splitting:** a part too large for one Lesson lacks a prerequisite step or capability (child Node), volume (tiers: top 50 words, then 100), or consolidation (thresholds: 60, then 90 wpm).
- **Review schedules:** set `pedagogy:review` to `{"kind":"fsrs"}` for what must be remembered, `{"kind":"never"}` for one-off steps, or `{"kind":"interval","days":30}` (choosing the period) for maintained states or capabilities that detrain. Defaults when unset: `never` for milestones, `fsrs` otherwise.
- **Reuse and grouping:** reuse an existing Node only unchanged (its metadata is shared across Missions). Group small Nodes checked together with a `lesson:<name>` tag within one section. Override adopted guidance in the Mission's own guidance, scoped to its Node.
