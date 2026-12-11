// Runs the github-script body of .github/workflows/pr-check.yml against a
// fake GitHub API. The script is read from the workflow file itself, so a
// pull request that changes pr-check is tested with the changed logic before
// it reaches every repository through @main.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const WORKFLOW = fileURLToPath(new URL('../.github/workflows/pr-check.yml', import.meta.url))

function loadScript() {
  const lines = readFileSync(WORKFLOW, 'utf8').split('\n')
  const start = lines.findIndex((line) => /^\s*script: \|\s*$/.test(line))
  assert.notEqual(start, -1, 'pr-check.yml has no "script: |" block')
  const indent = lines[start].search(/\S/)
  const body = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && line.search(/\S/) <= indent) break
    body.push(line)
  }
  const strip = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)))
  return body.map((l) => l.slice(strip)).join('\n')
}

const SCRIPT = loadScript()
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

const OWNER = 'yutna'
const REPO = 'sandbox'

function milestone(number, title) {
  return { number, title, state: 'open' }
}

// state: { pr, milestones, linked: [[...nodes], ...] } — `linked` is the
// sequence of GraphQL answers; the last one repeats.
async function run({ pr, milestones = [], linked = [[]], unassignable = [], graphqlError = null,
  graphqlPartial = null, serverErrorOn = [], serverErrorApplies = true, tags = [], milestoneRace = false,
  raceOnListAll = null, createError = null, exemptPaths = undefined, files = [], listFilesError = null }) {
  const state = structuredClone({ pr, milestones })
  state.pr.labels ??= []
  state.pr.assignees ??= []
  state.pr.milestone ??= null
  state.pr.body ??= ''
  state.pr.draft ??= false
  state.pr.user ??= { login: OWNER, type: 'User' }
  const calls = []
  let graphqlCalls = 0
  const failures = []
  const summary = []
  // A 500 after (or instead of) the change: what GitHub does when two runs
  // write the same thing at once.
  const maybe500 = (name, apply) => {
    if (!serverErrorOn.includes(name)) return apply()
    if (serverErrorApplies) apply()
    throw Object.assign(new Error(`Server Error (${name})`), { status: 500 })
  }

  const rest = {
    pulls: {
      get: async () => ({ data: structuredClone(state.pr) }),
      listFiles: async () => {
        calls.push(['listFiles'])
        if (listFilesError) throw Object.assign(new Error('Server Error'), { status: listFilesError })
        return { data: structuredClone(files) }
      },
    },
    git: {
      listMatchingRefs: async ({ ref }) => ({
        data: tags.filter((t) => `tags/${t}`.startsWith(ref)).map((t) => ({ ref: `refs/tags/${t}` })),
      }),
    },
    issues: {
      addAssignees: async ({ assignees }) => {
        calls.push(['addAssignees', assignees])
        // GitHub silently drops people it cannot assign (e.g. non-collaborators).
        maybe500('addAssignees', () => {
          for (const login of assignees) if (!unassignable.includes(login)) state.pr.assignees.push({ login })
        })
        return { data: { assignees: structuredClone(state.pr.assignees) } }
      },
      update: async ({ milestone: number }) => {
        calls.push(['setMilestone', number])
        maybe500('setMilestone', () => {
          state.pr.milestone = state.milestones.find((m) => m.number === number) ?? null
        })
        return { data: {} }
      },
      addLabels: async ({ labels }) => {
        calls.push(['addLabels', labels])
        maybe500('addLabels', () => {
          for (const name of labels) {
            if (!state.pr.labels.some((l) => l.name === name)) state.pr.labels.push({ name })
          }
        })
        return { data: [] }
      },
      removeLabel: async ({ name }) => {
        calls.push(['removeLabel', name])
        state.pr.labels = state.pr.labels.filter((l) => l.name !== name)
        return { data: [] }
      },
      listMilestones: async ({ state: wanted = 'open' }) => {
        // Another run creates the milestone between our two listings.
        if (wanted === 'all' && raceOnListAll && !state.milestones.some((m) => m.title === raceOnListAll)) {
          state.milestones.push({ number: 200, title: raceOnListAll, state: 'open' })
        }
        return {
          data: structuredClone(state.milestones.filter((m) => wanted === 'all' || m.state === wanted)),
        }
      },
      createMilestone: async ({ title }) => {
        calls.push(['createMilestone', title])
        const make = () => {
          const m = { number: 100 + state.milestones.length, title, state: 'open' }
          state.milestones.push(m)
          return m
        }
        if (createError) {
          make() // the request landed, the answer did not
          throw Object.assign(new Error('Server Error'), { status: createError })
        }
        if (milestoneRace) {
          make() // another run got there first
          throw Object.assign(new Error('Validation Failed: already_exists'), { status: 422 })
        }
        if (state.milestones.some((m) => m.title === title)) {
          throw Object.assign(new Error('Validation Failed: already_exists'), { status: 422 })
        }
        return { data: make() }
      },
    },
  }
  const github = {
    rest,
    paginate: async (fn, params) => (await fn(params)).data,
    graphql: async () => {
      if (graphqlError) throw new Error(graphqlError)
      if (graphqlPartial) {
        throw Object.assign(new Error('Could not resolve to an Issue'), {
          data: { repository: { pullRequest: { closingIssuesReferences: { nodes: graphqlPartial } } } },
        })
      }
      const nodes = linked[Math.min(graphqlCalls, linked.length - 1)]
      graphqlCalls += 1
      return { repository: { pullRequest: { closingIssuesReferences: { nodes } } } }
    },
  }
  const core = {
    info: () => {},
    notice: () => {},
    warning: () => {},
    setFailed: (message) => failures.push(message),
    summary: {
      addRaw(text) { summary.push(text); return this },
      write: async () => {},
    },
  }
  const context = {
    repo: { owner: OWNER, repo: REPO },
    payload: { pull_request: structuredClone(state.pr) },
  }
  const fastTimeout = (fn) => fn()

  // The workflow passes the input to the script as an environment variable.
  const saved = process.env.MILESTONE_EXEMPT_PATHS
  if (exemptPaths === undefined) delete process.env.MILESTONE_EXEMPT_PATHS
  else process.env.MILESTONE_EXEMPT_PATHS = exemptPaths
  try {
    await new AsyncFunction('github', 'context', 'core', 'setTimeout', SCRIPT)(
      github, context, core, fastTimeout,
    )
  } finally {
    if (saved === undefined) delete process.env.MILESTONE_EXEMPT_PATHS
    else process.env.MILESTONE_EXEMPT_PATHS = saved
  }
  return {
    pr: state.pr,
    calls,
    graphqlCalls,
    failures,
    failed: failures.length > 0,
    message: failures.join('\n'),
    summary: summary.join('\n'),
    labels: state.pr.labels.map((l) => l.name).sort(),
  }
}

const V010 = milestone(1, 'v0.1.0')
const V020 = milestone(2, 'v0.2.0')
const BACKLOG = milestone(3, 'Backlog')
const issue = (number, ms, nameWithOwner = `${OWNER}/${REPO}`) => ({
  number,
  milestone: ms ? { number: ms.number, title: ms.title, state: ms.state.toUpperCase() } : null,
  repository: { nameWithOwner },
})
const good = (overrides = {}) => ({
  number: 7,
  title: 'feat: add login',
  assignees: [{ login: OWNER }],
  milestone: V010,
  ...overrides,
})

// --- assignee -------------------------------------------------------------

test('assigns the author when the pull request has no assignees', async () => {
  const r = await run({
    pr: good({ assignees: [], user: { login: 'alice', type: 'User' } }),
    milestones: [V010],
  })
  assert.deepEqual(r.pr.assignees.map((a) => a.login), ['alice'])
  assert.equal(r.failed, false, r.message)
})

test('assigns the repository owner when the author is a bot', async () => {
  const r = await run({
    pr: good({ assignees: [], user: { login: 'dependabot[bot]', type: 'Bot' } }),
    milestones: [V010],
  })
  assert.deepEqual(r.pr.assignees.map((a) => a.login), [OWNER])
})

test('leaves existing assignees alone', async () => {
  const r = await run({ pr: good({ assignees: [{ login: 'bob' }] }), milestones: [V010] })
  assert.deepEqual(r.calls.filter(([c]) => c === 'addAssignees'), [])
})

// --- milestone ------------------------------------------------------------

test('inherits the version milestone of the linked issue', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes #3' }),
    milestones: [V010, V020],
    linked: [[issue(3, V020)]],
  })
  assert.equal(r.pr.milestone?.title, 'v0.2.0')
  assert.equal(r.failed, false, r.message)
})

test('retries the linked-issue lookup while GitHub has not linked the issue yet', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Fixes #3' }),
    milestones: [V010],
    linked: [[], [], [issue(3, V010)]],
  })
  assert.equal(r.graphqlCalls, 3)
  assert.equal(r.pr.milestone?.title, 'v0.1.0')
})

test('gives up after three retries', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Resolves #3' }),
    milestones: [V010],
    linked: [[]],
  })
  assert.equal(r.graphqlCalls, 4)
  assert.equal(r.failed, true)
})

test('does not retry when the body has no closing keyword', async () => {
  const r = await run({ pr: good({ milestone: null, body: 'see #3' }), milestones: [V010] })
  assert.equal(r.graphqlCalls, 1)
})

test('ignores linked issues from other repositories', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes other/repo#3' }),
    milestones: [V010],
    linked: [[issue(3, V010, 'other/repo')]],
  })
  assert.equal(r.pr.milestone, null)
  assert.equal(r.failed, true)
})

test('replaces a non-version pull request milestone with the linked issue version milestone', async () => {
  const r = await run({
    pr: good({ milestone: BACKLOG, body: 'Closes #3' }),
    milestones: [V010, BACKLOG],
    linked: [[issue(3, V010)]],
  })
  assert.equal(r.pr.milestone?.title, 'v0.1.0')
  assert.equal(r.failed, false, r.message)
})

test('keeps a version milestone set on the pull request', async () => {
  const r = await run({
    pr: good({ milestone: V020, body: 'Closes #3' }),
    milestones: [V010, V020],
    linked: [[issue(3, V010)]],
  })
  assert.equal(r.pr.milestone?.title, 'v0.2.0')
  assert.equal(r.graphqlCalls, 0)
})

test('fails with "move issue #N to a version milestone" when the linked issue is in Backlog', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes #9' }),
    milestones: [V010, BACKLOG],
    linked: [[issue(9, BACKLOG)]],
  })
  assert.equal(r.pr.milestone, null, 'Backlog must not be copied to the pull request')
  assert.equal(r.failed, true)
  assert.match(r.message, /move issue #9 to a version milestone/)
})

test('gives a bot pull request the lowest open version milestone by SemVer', async () => {
  const r = await run({
    pr: good({ milestone: null, assignees: [], user: { login: 'dependabot[bot]', type: 'Bot' },
      title: 'chore(deps): bump actions/checkout from 6 to 7' }),
    milestones: [BACKLOG, milestone(10, 'v0.10.0'), milestone(9, 'v0.9.1'), milestone(8, 'v1.0.0'), milestone(11, 'next')],
  })
  assert.equal(r.pr.milestone?.title, 'v0.9.1')
  assert.equal(r.failed, false, r.message)
})

const BOT = { user: { login: 'dependabot[bot]', type: 'Bot' }, title: 'chore(deps): bump x', milestone: null }

test('creates the next patch milestone for a bot pull request when no version milestone is open', async () => {
  const r = await run({ pr: good(BOT), milestones: [{ number: 1, title: 'v0.1.0', state: 'closed' }, BACKLOG] })
  assert.deepEqual(r.calls.filter(([c]) => c === 'createMilestone'), [['createMilestone', 'v0.1.1']])
  assert.equal(r.pr.milestone?.title, 'v0.1.1')
  assert.equal(r.failed, false, r.message)
})

test('counts a newer tag than any milestone when choosing the next patch', async () => {
  const r = await run({
    pr: good(BOT),
    milestones: [{ number: 1, title: 'v0.1.0', state: 'closed' }],
    tags: ['v0.1.0', 'v0.1.3'],
  })
  assert.equal(r.pr.milestone?.title, 'v0.1.4')
})

test('starts at v0.1.0 when there is no version milestone or release at all', async () => {
  const r = await run({ pr: good(BOT), milestones: [BACKLOG] })
  assert.equal(r.pr.milestone?.title, 'v0.1.0')
})

test('uses the milestone another run created a moment earlier', async () => {
  const r = await run({
    pr: good(BOT),
    milestones: [{ number: 1, title: 'v0.1.0', state: 'closed' }],
    milestoneRace: true,
  })
  assert.equal(r.pr.milestone?.title, 'v0.1.1')
  assert.equal(r.failed, false, r.message)
})

test('never creates a milestone for a human pull request', async () => {
  const r = await run({ pr: good({ milestone: null }), milestones: [{ number: 1, title: 'v0.1.0', state: 'closed' }] })
  assert.deepEqual(r.calls.filter(([c]) => c === 'createMilestone'), [])
  assert.equal(r.failed, true)
  assert.match(r.message, /no milestone/)
})

test('fails a human pull request without milestone or linked issue', async () => {
  const r = await run({ pr: good({ milestone: null }), milestones: [V010] })
  assert.equal(r.pr.milestone, null)
  assert.equal(r.failed, true)
  assert.match(r.message, /version milestone/)
})

test('fails a pull request whose milestone is not a version milestone', async () => {
  const r = await run({ pr: good({ milestone: BACKLOG }), milestones: [V010, BACKLOG] })
  assert.equal(r.failed, true)
  assert.match(r.message, /Backlog/)
})

// --- labels ---------------------------------------------------------------

const KIND = [
  ['feat', 'enhancement'], ['perf', 'enhancement'], ['fix', 'bug'], ['docs', 'documentation'],
  ['chore', 'chore'], ['refactor', 'chore'], ['test', 'chore'], ['ci', 'chore'],
  ['build', 'chore'], ['style', 'chore'], ['revert', 'chore'],
]
for (const [type, label] of KIND) {
  test(`labels a "${type}" pull request "${label}"`, async () => {
    const r = await run({ pr: good({ title: `${type}: something` }), milestones: [V010] })
    assert.deepEqual(r.labels, [label])
  })
}

test('replaces a stale kind label and keeps unrelated labels', async () => {
  const r = await run({
    pr: good({ title: 'fix(api): handle nulls', labels: [{ name: 'enhancement' }, { name: 'priority: high' }] }),
    milestones: [V010],
  })
  assert.deepEqual(r.labels, ['bug', 'priority: high'])
})

test('adds "breaking" for "!" and removes it when "!" is gone', async () => {
  const on = await run({ pr: good({ title: 'feat(api)!: drop v1' }), milestones: [V010] })
  assert.deepEqual(on.labels, ['breaking', 'enhancement'])
  const off = await run({
    pr: good({ title: 'feat(api): drop v1', labels: [{ name: 'breaking' }, { name: 'enhancement' }] }),
    milestones: [V010],
  })
  assert.deepEqual(off.labels, ['enhancement'])
})

test('does not touch labels that are already right', async () => {
  const r = await run({ pr: good({ labels: [{ name: 'enhancement' }] }), milestones: [V010] })
  assert.deepEqual(r.calls.filter(([c]) => c === 'addLabels' || c === 'removeLabel'), [])
})

// --- title and overall validation ------------------------------------------

for (const title of ['update stuff', 'feat:missing space', 'Feat: capital', 'feat(API): upper scope', 'feature: nope', 'feat: ']) {
  test(`rejects the title "${title}" and leaves labels alone`, async () => {
    const r = await run({ pr: good({ title, labels: [{ name: 'bug' }] }), milestones: [V010] })
    assert.equal(r.failed, true)
    assert.match(r.message, /Conventional Commits/)
    assert.deepEqual(r.labels, ['bug'])
  })
}

for (const title of ['feat: add login', 'fix(ui/button): x', 'chore(deps)!: bump', 'docs(readme.md): y', 'revert: "feat: x"']) {
  test(`accepts the title "${title}"`, async () => {
    const r = await run({ pr: good({ title }), milestones: [V010] })
    assert.equal(r.failed, false, r.message)
  })
}

test('passes a draft pull request that meets every rule', async () => {
  const r = await run({ pr: good({ draft: true }), milestones: [V010] })
  assert.equal(r.failed, false, r.message)
})

test('reports every problem in one failure and in the step summary', async () => {
  const r = await run({ pr: good({ title: 'update stuff', milestone: null }), milestones: [V010] })
  assert.equal(r.failures.length, 1)
  assert.match(r.message, /Conventional Commits/)
  assert.match(r.message, /milestone/)
  assert.match(r.summary, /Conventional Commits/)
})

// --- workflow shape ---------------------------------------------------------

test('pr-check never cancels a run in progress', () => {
  // Two events at once start two runs. A cancelled run can be the one in the
  // newer check suite, and GitHub then reports the required check as
  // cancelled although the other run passed. Every write here is idempotent
  // and every run validates freshly read state, so runs may overlap.
  const workflow = readFileSync(WORKFLOW, 'utf8')
  assert.doesNotMatch(workflow, /cancel-in-progress:\s*true/)
})

// --- closed milestones and unassignable authors ----------------------------

const V010_CLOSED = { number: 1, title: 'v0.1.0', state: 'closed' }

test('does not inherit a closed version milestone from a linked issue', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Fixes #3' }),
    milestones: [V010_CLOSED, V020],
    linked: [[issue(3, V010_CLOSED)]],
  })
  assert.equal(r.pr.milestone, null)
  assert.equal(r.failed, true)
  assert.match(r.message, /issue #3 is in closed milestone "v0\.1\.0"/)
})

test('fails a pull request in a closed version milestone', async () => {
  const r = await run({ pr: good({ milestone: V010_CLOSED }), milestones: [V010_CLOSED] })
  assert.equal(r.failed, true)
  assert.match(r.message, /closed/)
})

test('replaces a closed pull request milestone with the linked issue open one', async () => {
  const r = await run({
    pr: good({ milestone: V010_CLOSED, body: 'Fixes #3' }),
    milestones: [V010_CLOSED, V020],
    linked: [[issue(3, V020)]],
  })
  assert.equal(r.pr.milestone?.title, 'v0.2.0')
  assert.equal(r.failed, false, r.message)
})

test('assigns the repository owner when the author cannot be assigned', async () => {
  const r = await run({
    pr: good({ assignees: [], user: { login: 'stranger', type: 'User' } }),
    milestones: [V010],
    unassignable: ['stranger'],
  })
  assert.deepEqual(r.pr.assignees.map((a) => a.login), [OWNER])
  assert.equal(r.failed, false, r.message)
})

// --- robustness (deferred minors) -------------------------------------------

test('reports a GitHub API error readably and still sets the kind label', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes #3' }),
    milestones: [V010],
    graphqlError: 'Something went wrong while executing your query',
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /could not read the linked issues/)
  assert.deepEqual(r.labels, ['enhancement'])
})

test('ignores linked issues the token cannot see', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes #3' }),
    milestones: [V010, V020],
    linked: [[null, { number: 4, milestone: null, repository: null }, issue(3, V020)]],
  })
  assert.equal(r.pr.milestone?.title, 'v0.2.0')
  assert.equal(r.failed, false, r.message)
})

test('matches kind labels case-insensitively', async () => {
  const fix = await run({ pr: good({ title: 'fix: x', labels: [{ name: 'Enhancement' }] }), milestones: [V010] })
  assert.deepEqual(fix.labels, ['bug'])
  const feat = await run({ pr: good({ title: 'feat: x', labels: [{ name: 'Enhancement' }, { name: 'Breaking' }] }), milestones: [V010] })
  assert.deepEqual(feat.calls.filter(([c]) => c === 'addLabels'), [])
  assert.deepEqual(feat.labels, ['Enhancement'])
})

test('escapes the pull request title in the job summary', async () => {
  const r = await run({ pr: good({ title: 'update ![x](https://evil.example/a.png)' }), milestones: [V010] })
  assert.equal(r.failed, true)
  assert.doesNotMatch(r.summary, /!\[x\]\(https/)
  assert.match(r.summary, /evil\\?\.example/)
})

test('the caller re-checks a pull request when its labels change', () => {
  const caller = readFileSync(fileURLToPath(new URL('../.github/workflows/self-pr-check.yml', import.meta.url)), 'utf8')
  assert.match(caller, /\blabeled\b/)
  assert.match(caller, /\bunlabeled\b/)
})

// --- concurrent runs, closed PRs, partial errors (round 3) -------------------

test('a server error on a write does not fail the run when the state ends up right', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes #3', labels: [] }),
    milestones: [V010],
    linked: [[issue(3, V010)]],
    serverErrorOn: ['setMilestone', 'addLabels'],
  })
  assert.equal(r.failed, false, r.message)
  assert.equal(r.pr.milestone?.title, 'v0.1.0')
})

test('a server error that left the state wrong is reported, not thrown', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes #3' }),
    milestones: [V010],
    linked: [[issue(3, V010)]],
    serverErrorOn: ['setMilestone'],
    serverErrorApplies: false,
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /milestone/)
})

test('skips a closed or merged pull request', async () => {
  const r = await run({
    pr: good({ state: 'closed', title: 'update stuff', assignees: [], milestone: null }),
    milestones: [V010],
  })
  assert.equal(r.failed, false, r.message)
  assert.deepEqual(r.calls, [])
})

test('a bot pull request passes once the fallback set its milestone, even if the linked-issue lookup failed', async () => {
  const r = await run({
    pr: good({ milestone: null, user: { login: 'dependabot[bot]', type: 'Bot' }, title: 'chore(deps): bump x' }),
    milestones: [V010],
    graphqlError: 'Something went wrong',
  })
  assert.equal(r.pr.milestone?.title, 'v0.1.0')
  assert.equal(r.failed, false, r.message)
})

test('uses the partial data of a GraphQL error', async () => {
  const r = await run({
    pr: good({ milestone: null, body: 'Closes #3' }),
    milestones: [V010, V020],
    graphqlPartial: [null, issue(3, V020)],
  })
  assert.equal(r.pr.milestone?.title, 'v0.2.0')
  assert.equal(r.failed, false, r.message)
})

test('the github-script step retries server errors', () => {
  assert.match(readFileSync(WORKFLOW, 'utf8'), /^\s+retries: 3$/m)
})

// --- bot milestones in version order (round 4 review) ------------------------

test('two bot runs racing end up in one milestone', async () => {
  const r = await run({
    pr: good(BOT),
    milestones: [{ number: 1, title: 'v0.1.0', state: 'closed' }],
    raceOnListAll: 'v0.1.1',
  })
  assert.equal(r.pr.milestone?.title, 'v0.1.1')
  assert.deepEqual(r.calls.filter(([c]) => c === 'createMilestone'), [])
})

test('the next patch skips versions that already exist as tags', async () => {
  const r = await run({
    pr: good(BOT),
    milestones: [{ number: 1, title: 'v0.3.0', state: 'closed' }],
    tags: ['v0.3.0', 'v0.3.1', 'not-a-version'],
  })
  assert.equal(r.pr.milestone?.title, 'v0.3.2')
})

test('a server error while creating the milestone falls back to it once it exists', async () => {
  const r = await run({
    pr: good(BOT),
    milestones: [{ number: 1, title: 'v0.1.0', state: 'closed' }],
    createError: 502,
  })
  assert.equal(r.pr.milestone?.title, 'v0.1.1')
  assert.equal(r.failed, false, r.message)
})

// --- milestone-exempt-paths ---------------------------------------------------

const file = (filename, previous_filename) => (previous_filename ? { filename, previous_filename } : { filename })

test('a pull request that only touches an exempt path needs no milestone', async () => {
  const r = await run({
    pr: good({ milestone: null, title: 'docs(site): add the quickstart page', body: 'Closes #40' }),
    milestones: [V010, BACKLOG],
    linked: [[issue(40, BACKLOG)]],
    exemptPaths: 'site/',
    files: [file('site/src/pages/index.astro'), file('site/package.json')],
  })
  assert.equal(r.failed, false, r.message)
  assert.equal(r.pr.milestone, null)
  assert.equal(r.graphqlCalls, 0)
  assert.ok(!r.calls.some(([name]) => name === 'setMilestone'))
  assert.match(r.summary, /no milestone is needed/)
  assert.deepEqual(r.labels, ['documentation'])
})

test('one file outside the exempt paths keeps the milestone rule', async () => {
  const r = await run({
    pr: good({ milestone: null, title: 'docs(site): add the quickstart page' }),
    milestones: [V010],
    exemptPaths: 'site/',
    files: [file('site/src/pages/index.astro'), file('.github/workflows/pages.yml')],
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /no milestone/)
})

test('without the input the file list is never read', async () => {
  const r = await run({
    pr: good({ milestone: null }),
    milestones: [V010],
    files: [file('site/index.html')],
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /no milestone/)
  assert.ok(!r.calls.some(([name]) => name === 'listFiles'))
})

test('a file moved into an exempt path is not exempt', async () => {
  const r = await run({
    pr: good({ milestone: null, title: 'chore: move the guide' }),
    milestones: [V010],
    exemptPaths: 'site/',
    files: [file('site/guide.md', 'docs/guide.md')],
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /no milestone/)
})

test('a prefix without a slash matches only that folder', async () => {
  const r = await run({
    pr: good({ milestone: null }),
    milestones: [V010],
    exemptPaths: 'site',
    files: [file('site-old/index.html')],
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /no milestone/)
})

test('several prefixes, separated by spaces or new lines, are each exempt', async () => {
  const r = await run({
    pr: good({ milestone: null }),
    milestones: [V010],
    exemptPaths: 'site/\n  brand/',
    files: [file('site/index.html'), file('brand/logo.svg')],
  })
  assert.equal(r.failed, false, r.message)
})

test('a bot pull request on exempt paths gets no milestone and none is created', async () => {
  const r = await run({
    pr: good({ milestone: null, title: 'chore(deps): bump astro', user: { login: 'renovate[bot]', type: 'Bot' } }),
    milestones: [],
    tags: ['v0.1.0'],
    exemptPaths: 'site/',
    files: [file('site/package.json'), file('site/package-lock.json')],
  })
  assert.equal(r.failed, false, r.message)
  assert.ok(!r.calls.some(([name]) => name === 'createMilestone' || name === 'setMilestone'))
})

test('an empty file list is not exempt', async () => {
  const r = await run({
    pr: good({ milestone: null }),
    milestones: [V010],
    exemptPaths: 'site/',
    files: [],
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /no milestone/)
})

test('a file list that cannot be read falls back to the milestone rules', async () => {
  const r = await run({
    pr: good({ milestone: null }),
    milestones: [V010],
    exemptPaths: 'site/',
    listFilesError: 500,
    files: [file('site/index.html')],
  })
  assert.equal(r.failed, true)
  assert.match(r.message, /no milestone/)
})

test('an exempt pull request in a closed milestone still passes', async () => {
  const r = await run({
    pr: good({ milestone: { number: 9, title: 'v0.0.9', state: 'closed' } }),
    milestones: [V010],
    exemptPaths: 'site/',
    files: [file('site/index.html')],
  })
  assert.equal(r.failed, false, r.message)
})
