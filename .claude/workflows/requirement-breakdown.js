export const meta = {
  name: 'requirement-breakdown',
  description: 'Branch, decide extend-or-new feature, then business-analyst ⇄ business-analyst-reviewer loop (5 rounds), docs-placement check, then PR + merge via github-flow',
  whenToUse: 'A new requirement (idea, epic, PRD, client request, ticket) must be analyzed and broken down into features and tasks under docs/. Args: requirement text or file path, or {requirement, rounds?, slug?}.',
  phases: [
    { title: 'Branch', detail: 'github-flow start: sync base branch, create docs branch' },
    { title: 'Placement', detail: 'extend one or two existing features, or create a new one' },
    { title: 'Analyze & review', detail: 'business-analyst writes docs, business-analyst-reviewer comments, repeat' },
    { title: 'Docs placement', detail: 'docs-placement: verify structure of features, tasks, progress.md' },
    { title: 'PR', detail: 'github-flow finish: commit, PR, CI, merge' },
  ],
}

// ---------- input ----------
const input = typeof args === 'string' ? { requirement: args } : (args || {})
const REQUIREMENT = input.requirement
if (!REQUIREMENT || !String(REQUIREMENT).trim()) {
  return { ok: false, stage: 'input', reason: 'No requirement given. Pass the requirement text or a file path as args.' }
}
const ROUNDS = input.rounds ?? 5
const SLUG_HINT = input.slug ? `Suggested slug: \`${input.slug}\`.` : ''

const CONTEXT = `
You are running inside an automated workflow with no user available to answer questions.
- Do NOT ask the user anything (no AskUserQuestion). Do not ask about \`TBD\` fields in CLAUDE.md; the main session handles those.
- If something blocks you, stop and report it in your output instead of guessing destructively.

## Original requirement
(If this is a file path or URL, read it first.)
<requirement>
${REQUIREMENT}
</requirement>
${SLUG_HINT}`

// ---------- schemas ----------
const BRANCH_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'true if the branch is created and checked out' },
    base: { type: 'string' },
    branch: { type: 'string' },
    startCommit: { type: 'string' },
    reason: { type: 'string', description: 'Why it failed, if ok=false' },
  },
  required: ['ok'],
}

const PLACEMENT_SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: ['extend', 'new'] },
    features: {
      type: 'array',
      maxItems: 2,
      items: { type: 'string' },
      description: 'Slugs of the existing features to extend, main one first; empty when mode=new',
    },
    reason: { type: 'string' },
  },
  required: ['mode', 'features', 'reason'],
}

const BA_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'What was analyzed or changed in this round' },
    features: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          title: { type: 'string' },
          tasks: { type: 'array', items: { type: 'string' }, description: 'Task file paths added or changed by this breakdown' },
        },
        required: ['slug', 'tasks'],
      },
    },
    filesChanged: { type: 'array', items: { type: 'string' } },
    addressedComments: { type: 'array', items: { type: 'string' }, description: 'Reviewer comments addressed this round, and how' },
    declinedComments: { type: 'array', items: { type: 'string' }, description: 'Reviewer comments not applied, with reason' },
    openQuestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          recommendedDefault: { type: 'string' },
          file: { type: 'string' },
        },
        required: ['question'],
      },
    },
  },
  required: ['summary', 'features', 'filesChanged', 'openQuestions'],
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['ready', 'ready-with-fixes', 'needs-rework'] },
    summary: { type: 'string' },
    comments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['must', 'should', 'nit'], description: 'must = 🔴 Must fix, should = 🟡 Should fix, nit = 🟢 Nice to have' },
          file: { type: 'string' },
          comment: { type: 'string' },
          suggestion: { type: 'string' },
        },
        required: ['severity', 'comment'],
      },
    },
  },
  required: ['verdict', 'summary', 'comments'],
}

const DOCS_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    filesChecked: { type: 'array', items: { type: 'string' } },
    fixes: { type: 'array', items: { type: 'string' } },
    remainingProblems: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok', 'filesChecked', 'fixes', 'remainingProblems'],
}

const PR_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'true if the PR is merged' },
    prUrl: { type: 'string' },
    mergeCommit: { type: 'string' },
    ci: { type: 'string' },
    reason: { type: 'string', description: 'Why it stopped, if ok=false' },
  },
  required: ['ok'],
}

const fmtComments = (comments) =>
  comments
    .map((c, i) => `${i + 1}. [${c.severity === 'must' ? '🔴 Must fix' : c.severity === 'should' ? '🟡 Should fix' : '🟢 Nit'}]` +
      `${c.file ? ` \`${c.file}\`` : ''}: ${c.comment}${c.suggestion ? `\n   Suggestion: ${c.suggestion}` : ''}`)
    .join('\n')

// ---------- 1. Branch ----------
phase('Branch')
const branch = await agent(
  `${CONTEXT}

Invoke the \`github-flow\` skill in START mode for this requirement-breakdown work.
- This is a docs-only change: use branch type \`docs\`, e.g. \`docs/<requirement-slug>-breakdown\` (follow CLAUDE.md §5 naming if set).
- If the base branch in CLAUDE.md §5 is \`TBD\`, use the repo's default branch (\`gh repo view --json defaultBranchRef -q .defaultBranchRef.name\`, else \`main\`) and say so in the output.
- If the working tree has uncommitted changes, do NOT stash, commit, or discard them; carry them onto the new branch only if they are unrelated untracked template files (e.g. \`.claude/\`, \`docs/\`, \`CLAUDE.md\` scaffolding), otherwise return ok=false with the reason.
- Skip the "set task In progress" step; there is no task yet.
Return ok, base, branch, startCommit.`,
  { label: 'github-flow start', schema: BRANCH_SCHEMA, agentType: 'general-purpose' },
)
if (!branch || !branch.ok) {
  return { ok: false, stage: 'branch', reason: branch?.reason || 'Branch agent failed' }
}
log(`On branch ${branch.branch} (base ${branch.base})`)

// ---------- 2. Placement ----------
phase('Placement')
const placement = await agent(
  `${CONTEXT}

Decide where this requirement belongs. This step is read-only: do not write or edit any file.
Apply \`docs-placement\` → "Extend an existing feature, or create a new one?": read \`docs/features/progress.md\`, the specs under \`docs/features/\`, and enough code to know which features already cover the affected behaviour.
Return mode, features (existing slugs only, at most 2, main one first; empty when mode=new), and a short reason.`,
  { label: 'feature placement', schema: PLACEMENT_SCHEMA, agentType: 'business-analyst' },
)
if (!placement || (placement.mode === 'extend' && !placement.features.length)) {
  return { ok: false, stage: 'placement', branch: branch.branch, reason: 'No usable placement decision' }
}
const EXTEND = placement.mode === 'extend'
const PLACEMENT = EXTEND
  ? `## Placement (already decided)
EXTEND these existing features: ${placement.features.join(', ')} (main one first). Reason: ${placement.reason}
Follow \`docs-placement\` → "Extending an existing feature": do NOT create a new feature; add only the task(s) this requirement needs (a small change is one task), leave existing task files alone, and reopen the feature.`
  : `## Placement (already decided)
NEW feature. Reason: ${placement.reason}
Follow \`docs-placement\` → "New feature".`
log(`Placement: ${EXTEND ? `extend ${placement.features.join(' + ')}` : 'new feature'}`)

// ---------- 3. Analyze ⇄ review loop ----------
phase('Analyze & review')
const rounds = []
let lastBA = null
let lastReview = null

for (let i = 1; i <= ROUNDS; i++) {
  const baPrompt = i === 1
    ? `${CONTEXT}

${PLACEMENT}

Round ${i}/${ROUNDS}: analyze the requirement above and break it into small tasks (one PR each) with testable acceptance criteria, under the features named by the placement.
Use the \`docs-placement\` skill: write \`docs/features/{feature-name}.md\`, \`docs/tasks/{feature-name}/NNN-kebab-task.md\`, and update \`docs/features/progress.md\`, following the "Required structure" exactly (every heading, in order, no placeholders).
Record open questions with a recommended default in each feature spec. Do not commit.`
    : `${CONTEXT}

${PLACEMENT}

Round ${i}/${ROUNDS}: improve the existing breakdown under \`docs/\` based on the reviewer's comments below.
- Address every 🔴 Must fix and 🟡 Should fix comment. Apply 🟢 nits when cheap.
- If you disagree with a comment, leave the docs as they are and list it under declinedComments with your reason.
- Keep the \`docs-placement\` Required structure, keep slugs/numbering consistent, and keep \`progress.md\` in sync. Do not commit.

## Reviewer verdict: ${lastReview.verdict}
${lastReview.summary}

## Reviewer comments
${fmtComments(lastReview.comments)}`

  const ba = await agent(baPrompt, {
    label: `business-analyst #${i}`,
    phase: 'Analyze & review',
    agentType: 'business-analyst',
    schema: BA_SCHEMA,
  })
  if (!ba) return { ok: false, stage: `analyze round ${i}`, branch: branch.branch, reason: 'business-analyst agent failed', rounds }
  lastBA = ba

  const review = await agent(
    `${CONTEXT}

${PLACEMENT}

Round ${i}/${ROUNDS}: review the requirement analysis and breakdown the business-analyst just wrote/updated.
Scope: these features and files (plus \`docs/features/progress.md\`):
${ba.features.map((f) => `- ${f.slug}: docs/features/${f.slug}.md; tasks: ${f.tasks.join(', ')}`).join('\n')}
Files changed this round: ${ba.filesChanged.join(', ') || '(none reported)'}
${i > 1 ? `\nThe analyst addressed: ${(ba.addressedComments || []).join(' | ') || '—'}\nThe analyst declined: ${(ba.declinedComments || []).join(' | ') || '—'}\nJudge whether the declines are justified; re-raise them only if they still matter.` : ''}

Check coverage against the original requirement, gaps, testability of ACs, task sizing, dependencies, traceability, and the docs-placement Required structure.
Return each comment with a severity (must / should / nit), the file, and a concrete suggestion. Do not edit files.`,
    {
      label: `business-analyst-reviewer #${i}`,
      phase: 'Analyze & review',
      agentType: 'business-analyst-reviewer',
      schema: REVIEW_SCHEMA,
    },
  )
  if (!review) return { ok: false, stage: `review round ${i}`, branch: branch.branch, reason: 'business-analyst-reviewer agent failed', rounds }
  lastReview = review

  const count = (s) => review.comments.filter((c) => c.severity === s).length
  rounds.push({ round: i, baSummary: ba.summary, verdict: review.verdict, must: count('must'), should: count('should'), nit: count('nit') })
  log(`Round ${i}/${ROUNDS}: ${review.verdict} — 🔴 ${count('must')} · 🟡 ${count('should')} · 🟢 ${count('nit')}`)
}

// Final BA pass so the last review's comments are applied too.
const finalBA = await agent(
  `${CONTEXT}

${PLACEMENT}

Final pass: apply the last reviewer's comments to the docs under \`docs/\` (all 🔴 Must fix and 🟡 Should fix; nits when cheap). Same rules as before: keep the docs-placement Required structure and progress.md in sync, list declined comments with reasons. Do not commit.

## Reviewer verdict: ${lastReview.verdict}
${lastReview.summary}

## Reviewer comments
${fmtComments(lastReview.comments)}`,
  { label: 'business-analyst (final)', phase: 'Analyze & review', agentType: 'business-analyst', schema: BA_SCHEMA },
)
if (finalBA) lastBA = finalBA

// ---------- 4. Docs placement ----------
phase('Docs placement')
const docs = await agent(
  `${CONTEXT}

${PLACEMENT}

Invoke the \`docs-placement\` skill and verify every doc touched by this breakdown follows it:
${lastBA.features.map((f) => `- docs/features/${f.slug}.md and docs/tasks/${f.slug}/`).join('\n')}
- docs/features/progress.md (Summary row + per-feature task table for every feature and task; new tasks are \`Todo\`, existing tasks keep their status)

Check: correct folders, kebab-case names, 3-digit task numbering, every Required-structure heading present in order with no empty sections or \`{…}\`/\`…\` placeholders, metadata bullets present, every feature and task has a \`## Completion checklist\` (never N/A) whose items are verifiable, owner-tagged ([developer]/[tester]/[reviewer]), new items unticked (keep earlier ticks that are still true), the placement above was followed, relative links resolve, feature slug identical across spec/tasks folder/progress.md, "_Last updated_" set to today.
Fix any structural problem directly (structure only; do not change requirements content). Do not commit.`,
  { label: 'docs-placement check', schema: DOCS_SCHEMA, agentType: 'general-purpose' },
)

// ---------- 5. PR ----------
phase('PR')
const pr = await agent(
  `${CONTEXT}

Invoke the \`github-flow\` skill in FINISH mode on branch \`${branch.branch}\` (base \`${branch.base}\`).
This is a docs-only change (requirement breakdown), so:
- Gate: the test/lint/build commands in CLAUDE.md §3 do not apply (they may be \`TBD\`); the gate is the docs-placement check, which reported: ok=${docs?.ok}, remaining problems: ${(docs?.remainingProblems || []).join('; ') || 'none'}. If there are remaining problems, stop and return ok=false.
- Skip the "set task status to Done" step: these tasks are new and must stay \`Todo\`.
- Stage only files under \`docs/\` by name (plus any template scaffolding that was already untracked on the base branch only if the base branch has no commits yet — otherwise leave it unstaged and mention it).
- Commit type \`docs\`, e.g. \`docs(<slug>): break down <requirement> into features and tasks\`.
- PR body: summary, placement (${EXTEND ? `extends ${placement.features.join(', ')}` : 'new feature'}: ${placement.reason}), features & tasks list, review loop result (${rounds.map((r) => `R${r.round}: ${r.verdict} 🔴${r.must}/🟡${r.should}`).join(', ')}), and the open questions for the user.
Then wait for CI and merge per the skill. Return ok, prUrl, mergeCommit, ci.`,
  { label: 'github-flow finish', schema: PR_SCHEMA, agentType: 'general-purpose' },
)

return {
  ok: !!pr?.ok,
  branch: branch.branch,
  base: branch.base,
  placement,
  features: lastBA.features,
  rounds,
  finalReview: { verdict: lastReview.verdict, summary: lastReview.summary },
  docsCheck: docs,
  declinedComments: lastBA.declinedComments || [],
  openQuestions: lastBA.openQuestions,
  pr,
}
