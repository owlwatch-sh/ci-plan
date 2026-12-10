'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const { serverURL, timeoutMs, parseAnswer, plan, writeOutputs, main } = require('./index.js')

// stub serves the OIDC token endpoint and /ci/plan, answering the plan with
// each successive entry of answers (the last repeats): a number is that
// status, a string that raw body, `hang` never answers, anything else JSON.
async function stub(answers, { token = { value: 'oidc-token' } } = {}) {
  const seen = { plans: [], audiences: [] }
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/token')) {
      seen.audiences.push(new URL(req.url, 'http://x').searchParams.get('audience'))
      if (typeof token === 'number') res.statusCode = token
      res.end(typeof token === 'number' ? '' : JSON.stringify(token))
      return
    }
    // Only the plan endpoint answers: a gate that asked anywhere else would
    // otherwise pass every test.
    if (req.method !== 'POST' || req.url !== '/ci/plan') {
      res.statusCode = 404
      res.end()
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      seen.plans.push({ auth: req.headers.authorization, type: req.headers['content-type'], body })
      const a = answers[Math.min(seen.plans.length - 1, answers.length - 1)]
      if (a === 'hang') return
      if (typeof a === 'number') {
        res.statusCode = a
        res.end()
        return
      }
      res.end(typeof a === 'string' ? a : JSON.stringify(a))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${srv.address().port}`
  return {
    seen,
    env: (extra = {}) => ({
      INPUT_SERVER: origin,
      ACTIONS_ID_TOKEN_REQUEST_URL: `${origin}/token?api-version=2.0`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'req-token',
      ...extra,
    }),
    close: () => {
      srv.closeAllConnections()
      return new Promise((r) => srv.close(r))
    },
  }
}

// Waiting between tries counts instead of sleeping.
function waits() {
  const w = []
  return { waited: w, wait: async (ms) => void w.push(ms) }
}

// run is main with a captured output file, step summary and log.
async function run(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-plan-'))
  // Never patch process.stdout here: node --test reads each result from this
  // process's stdout, and a patched one loses them.
  let log = ''
  try {
    const full = { GITHUB_OUTPUT: path.join(dir, 'out'), GITHUB_STEP_SUMMARY: path.join(dir, 'sum'), ...env }
    const code = await main(full, { ...waits(), log: (s) => void (log += s) })
    const read = (f) => (fs.existsSync(f) && fs.statSync(f).isFile() ? fs.readFileSync(f, 'utf8') : '')
    return { code, output: read(full.GITHUB_OUTPUT), summary: read(full.GITHUB_STEP_SUMMARY), log }
  } finally {
    fs.rmSync(dir, { recursive: true })
  }
}

const reused = {
  skip: ['test-linux', 'build'],
  reasons: { 'test-linux': 'reused: candidate 7\'s run on commit abc1234, tree def5678', build: 'reused: candidate 7', 'test-windows': 'runs: image changed' },
}

test('server: https origin only, http just for loopback', () => {
  assert.equal(serverURL('https://hooks.owlwatch.sh').origin, 'https://hooks.owlwatch.sh')
  assert.ok(serverURL('http://127.0.0.1:8080'))
  assert.throws(() => serverURL('http://hooks.owlwatch.sh'))
  assert.throws(() => serverURL('https://hooks.owlwatch.sh/x'))
  assert.throws(() => serverURL('https://u:p@hooks.owlwatch.sh'))
})

test('timeout: seconds up to 60, anything else the default with a note', () => {
  assert.deepEqual(timeoutMs({}), { ms: 10_000, note: '' })
  assert.deepEqual(timeoutMs({ INPUT_TIMEOUT: ' 30 ' }), { ms: 30_000, note: '' })
  assert.deepEqual(timeoutMs({ INPUT_TIMEOUT: '0.5' }), { ms: 500, note: '' })
  for (const bad of ['0', '-1', '61', 'ten', 'Infinity']) {
    const t = timeoutMs({ INPUT_TIMEOUT: bad })
    assert.equal(t.ms, 10_000, bad)
    assert.match(t.note, /timeout must be seconds/, bad)
  }
})

test('main: the answer is the output, asked once with the token for the server origin, reasons in the summary', async () => {
  const s = await stub([reused])
  try {
    const got = await run(s.env())
    assert.equal(got.code, 0)
    assert.equal(got.output, 'skip=["test-linux","build"]\n')
    assert.equal(s.seen.plans.length, 1)
    assert.equal(s.seen.plans[0].auth, 'Bearer oidc-token')
    assert.equal(s.seen.plans[0].type, 'application/json')
    // The server answers from the token alone.
    assert.equal(s.seen.plans[0].body, '{}')
    assert.deepEqual(s.seen.audiences, [s.env().INPUT_SERVER])
    assert.match(got.log, /::notice title=Owlwatch CI plan::Leaves out test-linux, build/)
    assert.match(got.summary, /\| `test-linux` \| reused: candidate 7's run on commit abc1234/)
    assert.match(got.summary, /\| `test-windows` \| runs: image changed \|/)
    // And one line per job in the log, each starting with its id.
    assert.match(got.log, /^build: reused: candidate 7$/m)
    assert.match(got.log, /^test-linux: reused: candidate 7's run on commit abc1234, tree def5678$/m)
    assert.match(got.log, /^test-windows: runs: image changed$/m)
  } finally {
    await s.close()
  }
})

test('main: an empty answer runs everything, said as Owlwatch leaving nothing out', async () => {
  const s = await stub([{ skip: [] }])
  try {
    const got = await run(s.env())
    assert.equal(got.output, 'skip=[]\n')
    assert.match(got.log, /::notice title=Owlwatch CI plan::Every job runs: Owlwatch left nothing out\n$/)
  } finally {
    await s.close()
  }
})

test('main: why Owlwatch left nothing out is said, for the run and for each job', async () => {
  const s = await stub([
    { skip: [], why: 'no reuse offer for commit abc1234: no merge queue candidate passed it here' },
    { skip: [], reasons: { check: 'runs: image-unknown: the runner image is not known (image not recorded)', suite: 'runs: needed-by-run: a job that runs needs it\n::error::x' } },
  ])
  try {
    let got = await run(s.env())
    assert.equal(got.output, 'skip=[]\n')
    assert.match(got.log, /::notice title=Owlwatch CI plan::Every job runs: Owlwatch left nothing out: no reuse offer for commit abc1234: no merge queue candidate passed it here\n/)
    assert.match(got.summary, /Every job runs: Owlwatch left nothing out: no reuse offer/)
    got = await run(s.env())
    assert.equal(got.output, 'skip=[]\n')
    assert.match(got.log, /^check: runs: image-unknown: the runner image is not known \(image not recorded\)$/m)
    // A reason is one line, and can never start a workflow command.
    assert.match(got.log, /^suite: runs: needed-by-run: a job that runs needs it ::error::x$/m)
    assert.doesNotMatch(got.log, /^::error/m)
  } finally {
    await s.close()
  }
})

test('a refusal runs everything at once, never asked again', async () => {
  for (const status of [401, 403, 404, 429]) {
    const s = await stub([status, reused])
    try {
      const got = await plan(s.env(), waits())
      assert.deepEqual(got.skip, [], String(status))
      assert.match(got.why, new RegExp(`HTTP ${status}`))
      assert.equal(s.seen.plans.length, 1, String(status))
    } finally {
      await s.close()
    }
  }
})

test('a server error is asked once more: its answer stands, or everything runs', async () => {
  let s = await stub([503, reused])
  try {
    const w = waits()
    const got = await plan(s.env(), w)
    assert.deepEqual(got.skip, ['test-linux', 'build'])
    assert.equal(got.why, '')
    assert.equal(s.seen.plans.length, 2)
    assert.deepEqual(w.waited, [1_000])
  } finally {
    await s.close()
  }
  s = await stub([500, 502, reused])
  try {
    const got = await plan(s.env(), waits())
    assert.deepEqual(got.skip, [])
    assert.match(got.why, /^Owlwatch unreachable: Owlwatch answered HTTP 502/)
    assert.equal(s.seen.plans.length, 2)
  } finally {
    await s.close()
  }
})

test('a malformed answer runs everything, and is not asked again', async () => {
  const bad = [
    'not json',
    'null',
    '[]',
    {},
    { skip: 'test-linux' },
    { skip: null },
    { skip: [1] },
    { skip: [''] },
    { skip: ['two words'] },
    { skip: ['test\nlinux'] },
    // An id that could break out of the gated jobs' contains(..., '<id>').
    { skip: ["x'), true || ('"] },
    { skip: ['1job'] },
    { skip: ['a'.repeat(101)] },
    { skip: Array.from({ length: 257 }, (_, i) => `j${i}`) },
  ]
  for (const answer of bad) {
    const s = await stub([answer, reused])
    try {
      const got = await run(s.env())
      assert.equal(got.code, 0)
      assert.equal(got.output, 'skip=[]\n', JSON.stringify(answer).slice(0, 80))
      assert.match(got.log, /::warning title=Owlwatch CI plan::Every job runs: Owlwatch's answer/)
      assert.equal(s.seen.plans.length, 1)
    } finally {
      await s.close()
    }
  }
})

test('reasons that do not read as reasons are dropped; the skip list stands', () => {
  assert.deepEqual(parseAnswer(JSON.stringify({ skip: ['a'], reasons: ['x'] })).skip, ['a'])
  const got = parseAnswer(JSON.stringify({ skip: ['a', 'a', 'constructor'], reasons: { a: 'reused', b: 3, 'not an id': 'x', c: 'x'.repeat(900) }, why: 'y'.repeat(900) }))
  assert.deepEqual(got.skip, ['a', 'constructor'])
  assert.deepEqual(Object.keys(got.reasons).sort(), ['a', 'c'])
  assert.equal(got.reasons.c.length, 500)
  assert.equal(got.because.length, 500)
  assert.equal(got.reasons.constructor, undefined)
  assert.equal(parseAnswer(JSON.stringify({ skip: [], why: 3 })).because, '')
})

test('no id-token permission: everything runs, naming the fix, nothing asked', async () => {
  const s = await stub([reused])
  try {
    const got = await run({ INPUT_SERVER: s.env().INPUT_SERVER })
    assert.equal(got.code, 0)
    assert.equal(got.output, 'skip=[]\n')
    assert.match(got.log, /::warning title=Owlwatch CI plan::Every job runs: no OIDC token: .*id-token: write/)
    assert.equal(s.seen.plans.length, 0)
  } finally {
    await s.close()
  }
})

test('a token GitHub will not give runs everything', async () => {
  for (const token of [403, { value: '' }, { nope: 1 }]) {
    const s = await stub([reused], { token })
    try {
      const got = await plan(s.env(), waits())
      assert.deepEqual(got.skip, [], JSON.stringify(token))
      assert.match(got.why, /OIDC token request/)
      assert.equal(s.seen.plans.length, 0)
    } finally {
      await s.close()
    }
  }
})

test('a bad server input runs everything without asking', async () => {
  const s = await stub([reused])
  try {
    for (const server of ['http://hooks.owlwatch.sh', 'https://hooks.owlwatch.sh/ci/plan', 'not a url']) {
      const got = await plan(s.env({ INPUT_SERVER: server }), waits())
      assert.deepEqual(got.skip, [], server)
      assert.ok(got.why, server)
    }
    assert.equal(s.seen.plans.length, 0)
    assert.equal(s.seen.audiences.length, 0)
  } finally {
    await s.close()
  }
})

test('unreachable Owlwatch: asked twice, then everything runs', async () => {
  const s = await stub([reused])
  const env = s.env()
  await s.close()
  // The token comes from a live stub; the plan goes to a port nobody serves.
  const t = await stub([reused])
  try {
    const w = waits()
    const got = await plan({ ...env, ACTIONS_ID_TOKEN_REQUEST_URL: t.env().ACTIONS_ID_TOKEN_REQUEST_URL }, w)
    assert.deepEqual(got.skip, [])
    assert.match(got.why, /^Owlwatch unreachable:/)
    assert.equal(w.waited.length, 1)
  } finally {
    await t.close()
  }
})

test('an Owlwatch that never answers costs the timeout, twice, then everything runs', async () => {
  const s = await stub(['hang'])
  try {
    const start = Date.now()
    const got = await run(s.env({ INPUT_TIMEOUT: '0.3' }))
    const took = Date.now() - start
    assert.equal(got.code, 0)
    assert.equal(got.output, 'skip=[]\n')
    assert.match(got.log, /Every job runs: Owlwatch unreachable: timed out/)
    assert.equal(s.seen.plans.length, 2)
    assert.ok(took >= 500 && took < 5_000, `took ${took} ms`)
  } finally {
    await s.close()
  }
})

test('a bad timeout input is said and ignored: the answer still stands', async () => {
  const s = await stub([reused])
  try {
    const got = await run(s.env({ INPUT_TIMEOUT: 'soon' }))
    assert.equal(got.output, 'skip=["test-linux","build"]\n')
    assert.match(got.log, /::warning title=Owlwatch CI plan::timeout must be seconds/)
  } finally {
    await s.close()
  }
})

test('outputs are only ever a JSON array of job ids', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-plan-'))
  const quiet = () => {}
  try {
    const env = { GITHUB_OUTPUT: path.join(dir, 'out') }
    writeOutputs(env, { skip: ['ok', 'bad id'], reasons: {}, why: '', note: '' }, quiet)
    writeOutputs(env, { skip: 'ok', reasons: {}, why: '', note: '' }, quiet)
    writeOutputs(env, { skip: ['ok', 'also_ok'], reasons: null, why: '', note: '' }, quiet)
    assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'skip=[]\nskip=[]\nskip=["ok","also_ok"]\n')
  } finally {
    fs.rmSync(dir, { recursive: true })
  }
})

test('main succeeds whatever fails after the answer: a summary it cannot write, an output it cannot write', async () => {
  const s = await stub([reused])
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-plan-'))
  try {
    // A directory cannot be appended to.
    let got = await run(s.env({ GITHUB_STEP_SUMMARY: dir }))
    assert.equal(got.code, 0)
    assert.equal(got.output, 'skip=["test-linux","build"]\n')
    got = await run(s.env({ GITHUB_OUTPUT: dir }))
    assert.equal(got.code, 0)
    assert.match(got.log, /Every job runs: could not write the output/)
  } finally {
    fs.rmSync(dir, { recursive: true })
    await s.close()
  }
})
