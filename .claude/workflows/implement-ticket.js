export const meta = {
  name: 'implement-ticket',
  description: 'Full ticket cycle: github-flow start → (developer ⇄ reviewer ×3 → developer verifies checklist → tester E2E in real browser, ticks checklist) ×3 → docs-placement → github-flow finish',
  whenToUse: 'Implement one ticket/task end to end. Args: task file path (docs/tasks/<feature>/NNN-*.md), issue number, or ticket text; or {ticket, reviewRounds?, testCycles?}.',
  phases: [
    { title: 'Branch', detail: 'github-flow start: sync base branch, create task branch, task → In progress' },
    { title: 'Implement & review', detail: 'developer implements/fixes, reviewer comments, up to 3 rounds per cycle' },
    { title: 'E2E test', detail: 'tester writes/updates E2E from the ticket E2E section and runs it in a real browser' },
    { title: 'Docs', detail: 'docs-placement: verify completion checklist, sync feature + progress.md' },
    { title: 'PR', detail: 'github-flow finish: checklist gate, commit, PR, CI, merge' },
  ],
}

// ---------- input ----------
const input = typeof args === 'string' || typeof args === 'number' ? { ticket: String(args) } : (args || {})
const TICKET = input.ticket
if (!TICKET || !String(TICKET).trim()) {
  return { ok: false, stage: 'input', reason: 'No ticket given. Pass a task file path, issue number, or ticket text as args.' }
}
const REVIEW_ROUNDS = input.reviewRounds ?? 3
const TEST_CYCLES = input.testCycles ?? 3

const CONTEXT = `
You are running inside an automated workflow with no user available to answer questions.
- Do NOT ask the user anything (no AskUserQuestion). Do not ask about \`TBD\` fields in CLAUDE.md; the main session handles those.
- If something blocks you, stop and report it in your output instead of guessing destructively.
- Do not commit, push, or switch branches unless this prompt tells you to.

## Ticket
(If this is a task file path, read it and its feature spec in docs/features/. If it is an issue number, run \`gh issue view <n>\`.)
<ticket>
${TICKET}
</ticket>`

// ---------- schemas ----------
const BRANCH_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    base: { type: 'string' },
    branch: { type: 'string' },
    startCommit: { type: 'string' },
    taskFile: { type: 'string', description: 'docs/tasks/... path of the task, if any' },
    reason: { type: 'string' },
  },
  required: ['ok'],
}

const CHECKLIST_SCHEMA = {
  type: 'object',
  description: 'State of the task file ## Completion checklist after your update',
  properties: {
    status: { type: 'string', description: 'Task Status field after your update (Todo / In progress / In review / Done / Blocked)' },
    ticked: { type: 'array', items: { type: 'string' } },
    unticked: { type: 'array', items: { type: 'string' } },
  },
  required: ['status', 'unticked'],
}

const DEV_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    addressed: { type: 'array', items: { type: 'string' }, description: 'Review comments / E2E failures fixed, and how' },
    declined: { type: 'array', items: { type: 'string' }, description: 'Comments not applied, with reason' },
    checks: {
      type: 'array',
      description: 'CLAUDE.md §3 checks run (unit tests, lint, type-check, build)',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, command: { type: 'string' }, passed: { type: 'boolean' }, output: { type: 'string' } },
        required: ['name', 'passed'],
      },
    },
    blocked: { type: 'string', description: 'Set only if the work cannot continue' },
    checklist: CHECKLIST_SCHEMA,
  },
  required: ['summary', 'filesChanged', 'checks', 'checklist'],
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approve', 'approve-with-fixes', 'request-changes'] },
    summary: { type: 'string' },
    comments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['must', 'should', 'nit'], description: 'must = 🔴 Must fix, should = 🟡 Should fix, nit = 🟢 Nice to have' },
          file: { type: 'string' },
          line: { type: 'number' },
          comment: { type: 'string' },
          suggestion: { type: 'string' },
        },
        required: ['severity', 'comment'],
      },
    },
  },
  required: ['verdict', 'summary', 'comments'],
}

const TEST_SCHEMA = {
  type: 'object',
  properties: {
    e2eEnabled: { type: 'boolean', description: 'false if CLAUDE.md §4 disables E2E or the ticket has no user-facing flow' },
    command: { type: 'string', description: 'Exact command used to run the suite' },
    specFiles: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
    cases: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'E2E-n from the ticket, or a new id for gap tests' },
          acs: { type: 'string', description: 'ACs covered, e.g. AC1, AC3' },
          title: { type: 'string' },
          status: { type: 'string', enum: ['passed', 'failed', 'flaky', 'blocked'] },
          classification: { type: 'string', enum: ['n/a', 'app-bug', 'test-bug', 'environment'], description: 'For non-passed cases' },
          error: { type: 'string', description: 'Failure message / expected vs actual' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Paths to screenshots, traces, videos, report' },
        },
        required: ['id', 'title', 'status'],
      },
    },
    coverageGaps: { type: 'array', items: { type: 'string' }, description: 'ACs or scenarios not automated, and why' },
    checklist: CHECKLIST_SCHEMA,
  },
  required: ['e2eEnabled', 'summary', 'cases', 'checklist'],
}

const DOCS_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'true if docs are consistent and the task checklist is fully ticked with status Done' },
    filesUpdated: { type: 'array', items: { type: 'string' } },
    taskStatus: { type: 'string' },
    uncheckedItems: { type: 'array', items: { type: 'string' }, description: 'Task Completion checklist items still unticked' },
    problems: { type: 'array', items: { type: 'string' }, description: 'Inconsistencies, e.g. ticked item without evidence, Status Done with unticked items' },
  },
  required: ['ok', 'filesUpdated', 'taskStatus', 'uncheckedItems'],
}

const PR_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: 'true if the PR is merged' },
    prUrl: { type: 'string' },
    mergeCommit: { type: 'string' },
    ci: { type: 'string' },
    taskStatus: { type: 'string' },
    reason: { type: 'string' },
  },
  required: ['ok'],
}

// ---------- checklist rules ----------
const DEV_CHECKLIST = `
## Completion checklist (definition of done; see docs-placement → Task status change)
After your work, update the task file's \`## Completion checklist\` with the \`docs-placement\` skill:
- Tick \`[developer]\` items only when verified in THIS session (AC implemented and covered by a passing test; command run and passed), and append evidence (\`— result · command · date\`). Tick the matching ACs in \`## Acceptance criteria\` too.
- Untick any item that is no longer true. If you changed code in this step, UNTICK the \`[reviewer]\` item (the change hasn't been reviewed yet).
- Never tick \`[tester]\` items. Tick \`[reviewer]\` items only when this prompt says the latest review is clean.
- If every checklist item is ticked, set Status: Done; otherwise In progress / In review. Keep progress.md in sync.
Return the checklist state (status, ticked, unticked).`

// ---------- helpers ----------
const sev = (s) => (s === 'must' ? '🔴 Must fix' : s === 'should' ? '🟡 Should fix' : '🟢 Nit')
const fmtComments = (cs) =>
  cs.map((c, i) => `${i + 1}. [${sev(c.severity)}]${c.file ? ` \`${c.file}${c.line ? `:${c.line}` : ''}\`` : ''}: ${c.comment}` +
    `${c.suggestion ? `\n   Suggestion: ${c.suggestion}` : ''}`).join('\n')
const blocking = (r) => r.comments.filter((c) => c.severity === 'must' || c.severity === 'should')
const failedCases = (t) => t.cases.filter((c) => c.status !== 'passed')
const fmtFailures = (cases) =>
  cases.map((c) => `- **${c.id}** (${c.acs || '—'}) ${c.title}: ${c.status}${c.classification ? ` [${c.classification}]` : ''}` +
    `${c.error ? `\n  Error: ${c.error}` : ''}${c.evidence?.length ? `\n  Evidence: ${c.evidence.join(', ')}` : ''}`).join('\n')
const fmtChecks = (checks) => (checks || []).map((c) => `${c.name}: ${c.passed ? 'pass' : 'FAIL'}`).join(', ') || 'none reported'

// ---------- 1. Branch ----------
phase('Branch')
const branch = await agent(
  `${CONTEXT}

Invoke the \`github-flow\` skill in START mode for this ticket.
- If the base branch in CLAUDE.md §5 is \`TBD\`, return ok=false with that reason (the main session must ask the user).
- If the working tree has uncommitted changes, do NOT stash, commit, or discard them; return ok=false with the reason.
- Set the task status to \`In progress\` with the \`docs-placement\` skill (task file + progress.md) and fill its **Branch / PR** field with the branch name.
Return ok, base, branch, startCommit, taskFile.`,
  { label: 'github-flow start', schema: BRANCH_SCHEMA, agentType: 'general-purpose' },
)
if (!branch?.ok) return { ok: false, stage: 'branch', reason: branch?.reason || 'Branch agent failed' }
log(`On branch ${branch.branch} (base ${branch.base})`)

// ---------- 2–3. Cycles: implement ⇄ review, then E2E ----------
const history = []
let feedback = null          // { kind: 'review' | 'e2e', text }
let lastReview = null
let lastTest = null
let lastDev = null

for (let cycle = 1; cycle <= TEST_CYCLES; cycle++) {
  // ----- Step 1: developer ⇄ reviewer -----
  for (let round = 1; round <= REVIEW_ROUNDS; round++) {
    const tag = `C${cycle}R${round}`
    let devPrompt
    if (!feedback) {
      devPrompt = `${CONTEXT}

Implement this ticket end to end (backend + frontend as needed) on the current branch \`${branch.branch}\`.
Write unit tests covering every acceptance criterion, then run the CLAUDE.md §3 checks (unit tests, lint, type-check, build) and report each result.
Do not write E2E tests; the tester owns those.
${DEV_CHECKLIST}`
    } else if (feedback.kind === 'review') {
      devPrompt = `${CONTEXT}

Cycle ${cycle}, round ${round}: fix the code on branch \`${branch.branch}\` based on the reviewer's comments below.
- Fix every 🔴 Must fix and 🟡 Should fix. Apply 🟢 nits when cheap.
- If you disagree with a comment, leave the code and list it under \`declined\` with your reason.
- Keep/extend unit tests, re-run the CLAUDE.md §3 checks, and report each result.
${DEV_CHECKLIST}

${feedback.text}`
    } else {
      devPrompt = `${CONTEXT}

Cycle ${cycle}, round ${round}: the E2E suite run by the tester in a real browser has failures. Fix them on branch \`${branch.branch}\`.
- For **app-bug** failures: fix the application code; add a unit test that reproduces the bug where possible.
- For **environment** failures: fix the app setup/config/seed data if that is the cause.
- For **test-bug** failures: do NOT edit E2E test files (the tester owns them). If you believe the test is wrong, explain why under \`declined\`; the tester will see it.
- Open the evidence files (screenshots, traces) to understand each failure.
- Re-run the CLAUDE.md §3 checks and report each result.
${DEV_CHECKLIST}

## E2E results (${lastTest.summary})
${fmtFailures(failedCases(lastTest))}${feedback.openReview ? `\n\n## Still-open review comments (fix these too)\n${feedback.openReview}` : ''}`
    }

    const dev = await agent(devPrompt, {
      label: `developer ${tag}`,
      phase: 'Implement & review',
      agentType: 'developer',
      schema: DEV_SCHEMA,
    })
    if (!dev) return { ok: false, stage: `develop ${tag}`, branch: branch.branch, reason: 'developer agent failed', history }
    if (dev.blocked) return { ok: false, stage: `develop ${tag}`, branch: branch.branch, reason: dev.blocked, history }
    lastDev = dev

    const review = await agent(
      `${CONTEXT}

Cycle ${cycle}, round ${round}: review the changes on branch \`${branch.branch}\` against base \`${branch.base}\`
(\`git diff ${branch.base}...HEAD\` plus uncommitted changes: \`git diff\`, \`git status\`) against the ticket's acceptance criteria.
Developer summary: ${dev.summary}
Files changed: ${dev.filesChanged.join(', ') || '(none reported)'}
Checks reported by the developer: ${fmtChecks(dev.checks)}
${dev.addressed?.length ? `Addressed: ${dev.addressed.join(' | ')}` : ''}
${dev.declined?.length ? `Declined by developer: ${dev.declined.join(' | ')}\nJudge whether each decline is justified; re-raise only if it still matters.` : ''}
${lastTest && failedCases(lastTest).length ? `Previous E2E failures the developer was fixing:\n${fmtFailures(failedCases(lastTest))}\nVerify the fixes address the root cause.` : ''}

Return each comment with a severity (must / should / nit), file, line, and a concrete suggestion. Do not edit files.`,
      { label: `reviewer ${tag}`, phase: 'Implement & review', agentType: 'reviewer', schema: REVIEW_SCHEMA },
    )
    if (!review) return { ok: false, stage: `review ${tag}`, branch: branch.branch, reason: 'reviewer agent failed', history }
    lastReview = review

    const n = (s) => review.comments.filter((c) => c.severity === s).length
    history.push({ step: tag, kind: 'review', verdict: review.verdict, must: n('must'), should: n('should'), nit: n('nit'), checks: fmtChecks(dev.checks) })
    log(`${tag}: ${review.verdict} — 🔴 ${n('must')} · 🟡 ${n('should')} · 🟢 ${n('nit')} | checks: ${fmtChecks(dev.checks)}`)

    feedback = { kind: 'review', text: `## Reviewer verdict: ${review.verdict}\n${review.summary}\n\n## Comments\n${fmtComments(review.comments)}` }
    if (blocking(review).length === 0) {
      if (round < REVIEW_ROUNDS) log(`${tag}: no 🔴/🟡 comments left — skipping remaining review rounds`)
      break
    }
  }

  // Rounds exhausted with 🔴/🟡 left: one more fix, then a confirming review.
  if (blocking(lastReview).length > 0) {
    const fix = await agent(
      `${CONTEXT}

Cycle ${cycle}, final fix before E2E: apply the last reviewer's comments on branch \`${branch.branch}\` (all 🔴 Must fix and 🟡 Should fix; nits when cheap; list declines with reasons). Re-run the CLAUDE.md §3 checks and report each result.
${DEV_CHECKLIST}

${feedback.text}`,
      { label: `developer C${cycle} final fix`, phase: 'Implement & review', agentType: 'developer', schema: DEV_SCHEMA },
    )
    if (fix) lastDev = fix
    const confirm = await agent(
      `${CONTEXT}

Cycle ${cycle}, confirming review: check that the developer resolved these comments on branch \`${branch.branch}\` (diff vs \`${branch.base}\` plus uncommitted changes), and flag any new problem the fix introduced. Do not edit files.
Developer summary: ${fix?.summary || '(fix agent failed)'}
Declined by developer: ${(fix?.declined || []).join(' | ') || 'none'}

${feedback.text}`,
      { label: `reviewer C${cycle} confirm`, phase: 'Implement & review', agentType: 'reviewer', schema: REVIEW_SCHEMA },
    )
    if (confirm) {
      lastReview = confirm
      const n = (x) => confirm.comments.filter((c) => c.severity === x).length
      history.push({ step: `C${cycle}confirm`, kind: 'review', verdict: confirm.verdict, must: n('must'), should: n('should'), nit: n('nit'), checks: fmtChecks(fix?.checks) })
      log(`C${cycle} confirm: ${confirm.verdict} — 🔴 ${n('must')} · 🟡 ${n('should')} · 🟢 ${n('nit')}`)
      feedback = { kind: 'review', text: `## Reviewer verdict: ${confirm.verdict}\n${confirm.summary}\n\n## Comments\n${fmtComments(confirm.comments)}` }
    }
  }

  // Review clean → developer verifies and ticks [developer] + [reviewer] checklist items.
  const reviewClean = blocking(lastReview).length === 0
  if (reviewClean) {
    const mark = await agent(
      `${CONTEXT}

Cycle ${cycle}: the latest review of branch \`${branch.branch}\` is clean (verdict ${lastReview.verdict}, no unresolved 🔴 Must fix / 🟡 Should fix).
Do NOT change application code in this step. Verify and update the task's \`## Completion checklist\`:
- Re-run the CLAUDE.md §3 checks (unit tests, lint, type-check, build). Tick each \`[developer]\` item that is verified now, with evidence; untick any that fail.
- Tick the \`[reviewer]\` item with evidence: \`— ${lastReview.verdict}, 0 🔴 / 0 🟡 · cycle ${cycle}\`.
- Leave \`[tester]\` items as they are.
- If every item is ticked, set Status: Done; otherwise In review. Sync progress.md.
Report the checks and the checklist state (summary, filesChanged = docs only).`,
      { label: `developer C${cycle} verify checklist`, phase: 'Implement & review', agentType: 'developer', schema: DEV_SCHEMA, effort: 'low' },
    )
    if (mark) {
      lastDev = { ...lastDev, checks: mark.checks, checklist: mark.checklist }
      log(`C${cycle} checklist after developer: ${mark.checklist.status} — unticked: ${mark.checklist.unticked.join('; ') || 'none'}`)
    }
  } else {
    log(`C${cycle}: review still has 🔴/🟡 comments — [reviewer] checklist item stays unticked`)
  }

  // ----- Step 2: tester -----
  const test = await agent(
    `${CONTEXT}

Cycle ${cycle}/${TEST_CYCLES}: write or update the E2E test suite for this ticket based on its \`## E2E scenarios\` section (automate every **E2E-n** scenario; add tests for AC flows the scenarios miss and list them as coverage gaps).
Then start the app and run the suite in a real browser per CLAUDE.md §3/§4 (traces and screenshots on failure).
${cycle > 1 ? `This is a re-test after the developer fixed earlier failures. Re-run the full suite for this ticket.\nDeveloper notes on possible test bugs: ${(lastDev?.declined || []).join(' | ') || 'none'} — if a test really is wrong, fix the test (never weaken it to hide an app bug).` : ''}
Only edit E2E test files and fixtures, never application code.
Return one entry per test case: id (E2E-n), ACs, status (passed / failed / flaky / blocked), classification for non-passed cases, the error, and evidence file paths.
If CLAUDE.md §4 disables E2E or the ticket has no user-facing flow, return e2eEnabled=false with an empty case list.

Then update the task's \`## Completion checklist\` (definition of done) with the \`docs-placement\` skill:
- All cases passed in the final full re-run → tick the \`[tester]\` items with evidence (\`— N/N passed · <command> · <date>\`). E2E disabled / no user flow → tick as \`N/A — <reason>\`.
- Any case failed / flaky / blocked → leave or make the \`[tester]\` items unticked; if Status was Done, set it back to In review.
- Never tick \`[developer]\` or \`[reviewer]\` items.
- If every checklist item is now ticked, set Status: Done (task file + progress.md, recompute the feature).
Return the checklist state (status, ticked, unticked).`,
    { label: `tester C${cycle}`, phase: 'E2E test', agentType: 'tester', schema: TEST_SCHEMA },
  )
  if (!test) return { ok: false, stage: `e2e cycle ${cycle}`, branch: branch.branch, reason: 'tester agent failed', history }
  lastTest = test

  if (!test.e2eEnabled) {
    history.push({ step: `C${cycle}E2E`, kind: 'e2e', result: 'skipped (E2E disabled / no user flow)' })
    log(`C${cycle} E2E: skipped — ${test.summary}`)
    break
  }

  const failed = failedCases(test)
  history.push({ step: `C${cycle}E2E`, kind: 'e2e', passed: test.cases.length - failed.length, failed: failed.length })
  log(`C${cycle} E2E: ${test.cases.length - failed.length}/${test.cases.length} passed`)
  if (failed.length === 0) break
  feedback = { kind: 'e2e', openReview: reviewClean ? '' : fmtComments(blocking(lastReview)) }
  if (cycle === TEST_CYCLES) log(`E2E still failing after ${TEST_CYCLES} cycles`)
}

const e2eFailed = lastTest?.e2eEnabled ? failedCases(lastTest) : []
const reviewBlocking = lastReview ? lastReview.comments.filter((c) => c.severity === 'must') : []
const checksFailed = (lastDev?.checks || []).filter((c) => !c.passed)
const lastChecklist = lastTest?.checklist || lastDev?.checklist

// ---------- 4. Docs ----------
phase('Docs')
const docs = await agent(
  `${CONTEXT}

Use the \`docs-placement\` skill to check and sync the docs for this ticket${branch.taskFile ? ` (\`${branch.taskFile}\`)` : ''}. You are NOT an owner of any checklist item: never tick a task checklist item yourself.
- Task file: verify the \`## Completion checklist\` is consistent. Every ticked item must have evidence, and Status must be \`Done\` if and only if every item is ticked. If Status says Done but items are unticked, set it to \`In review\` and report it as a problem.
  For reference, the workflow saw: checks ${fmtChecks(lastDev?.checks)}; E2E ${lastTest?.e2eEnabled ? `${lastTest.cases.length - e2eFailed.length}/${lastTest.cases.length} passed` : 'n/a'}; last review ${lastReview?.verdict} with ${reviewBlocking.length} unresolved 🔴.
- Keep the **Branch / PR** field set to \`${branch.branch}\`.
- Recompute the feature: tick feature checklist items that are verifiably true (e.g. "all tasks Done"), update the feature status and the progress.md Summary row + task row.
- If the implementation changed anything the feature spec, architecture docs, or an ADR describes, update them (new ADR if a real decision was made).
Do not commit. Return ok, filesUpdated, taskStatus, uncheckedItems, problems.`,
  { label: 'docs-placement sync', schema: DOCS_SCHEMA, agentType: 'general-purpose' },
)

const checklistDone = docs ? docs.taskStatus === 'Done' && docs.uncheckedItems.length === 0 : lastChecklist?.status === 'Done' && lastChecklist.unticked.length === 0
const shippable = checklistDone && e2eFailed.length === 0 && reviewBlocking.length === 0 && checksFailed.length === 0

const result = {
  branch: branch.branch,
  base: branch.base,
  taskFile: branch.taskFile,
  history,
  checklist: docs ? { status: docs.taskStatus, unticked: docs.uncheckedItems, problems: docs.problems } : lastChecklist,
  lastReview: lastReview && { verdict: lastReview.verdict, summary: lastReview.summary, comments: lastReview.comments },
  checks: lastDev?.checks,
  e2e: lastTest && { enabled: lastTest.e2eEnabled, command: lastTest.command, specFiles: lastTest.specFiles, cases: lastTest.cases, coverageGaps: lastTest.coverageGaps },
  docs,
}

if (!shippable) {
  log('Not shipping: completion checklist not fully ticked (or failing E2E / unresolved 🔴 / failing checks). Branch left for follow-up.')
  return {
    ok: false,
    stage: 'gate',
    reason: [
      e2eFailed.length && `${e2eFailed.length} E2E case(s) not passing`,
      reviewBlocking.length && `${reviewBlocking.length} unresolved 🔴 review comment(s)`,
      checksFailed.length && `failing checks: ${checksFailed.map((c) => c.name).join(', ')}`,
      !checklistDone && `completion checklist not done (status ${docs?.taskStatus || lastChecklist?.status}; unticked: ${(docs?.uncheckedItems || lastChecklist?.unticked || []).join('; ') || '?'})`,
    ].filter(Boolean).join('; '),
    ...result,
  }
}

// ---------- 5. PR ----------
phase('PR')
const pr = await agent(
  `${CONTEXT}

Invoke the \`github-flow\` skill in FINISH mode on branch \`${branch.branch}\` (base \`${branch.base}\`).
- Gate: re-run the CLAUDE.md §3 checks yourself (and the E2E command \`${lastTest?.command || 'n/a'}\` if E2E is enabled). If anything fails, stop and return ok=false.
- Completion checklist gate: the task's checklist must be fully ticked with evidence and Status \`Done\` (set by the developer/tester). Do NOT tick items yourself; if any item is unticked, stop and return ok=false listing them.
- Stage files by name; never commit secrets, \`.env*\`, \`.claude/settings.local.json\`, or test artifacts (traces, screenshots, reports) unless the repo already tracks them.
- PR body: follow the skill's template; under "Test results" include the unit/lint/build results and the E2E table (id, ACs, status) below; add a "Review loop" line: ${history.map((h) => h.kind === 'review' ? `${h.step} ${h.verdict} 🔴${h.must}/🟡${h.should}` : `${h.step} ${h.result || `${h.passed} passed/${h.failed} failed`}`).join(', ')}.
E2E cases:
${(lastTest?.cases || []).map((c) => `- ${c.id} (${c.acs || '—'}) ${c.title}: ${c.status}`).join('\n') || '- n/a'}
Then wait for CI and merge per the skill. Return ok, prUrl, mergeCommit, ci, taskStatus.`,
  { label: 'github-flow finish', phase: 'PR', schema: PR_SCHEMA, agentType: 'general-purpose' },
)

return { ok: !!pr?.ok, ...result, pr }
