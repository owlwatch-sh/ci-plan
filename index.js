// Owlwatch CI plan gate. docs/glidepath.md, "The `owlwatch-plan` gate asks
// over the public door, and runs everything when it cannot", is the design;
// docs/glidepath-reuse.md is its first input, reuse on main.
//
// Asks the Owlwatch server which of this run's jobs it can leave out and
// writes them as `skip`, a JSON array of job ids. The server answers from the
// run's OIDC token alone, which names the repository, run, attempt, commit,
// ref and workflow, so nothing else is sent. It fails open: no token, an
// error, a refusal, silence or an answer it cannot read outputs `[]`, which
// runs every job, and the step always succeeds. The output is only ever a
// JSON array of job ids.
//
// No dependencies, so nothing is installed or bundled per run. It is
// published on its own (owlwatch-sh/ci-plan), so it shares no code with the
// runner picker (actions/runner), whose HTTP and OIDC helpers it copies.
'use strict'

const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')

const DEFAULT_SERVER = 'https://hooks.owlwatch.sh'
const CONNECT_TIMEOUT_MS = 2_000
const DEFAULT_TIMEOUT_MS = 10_000
// The gate job's timeout-minutes is 5 (internal/ciplan, planJob): the token
// and two asks at this cap stay well inside it.
const MAX_TIMEOUT_MS = 60_000
const RETRY_MS = 1_000
// GitHub's rule for a job id. It also keeps every id safe inside the gated
// jobs' `contains(fromJSON(...), '<id>')`.
const JOB_ID = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/
// A workflow has at most 256 jobs.
const MAX_JOBS = 256
const TITLE = 'Owlwatch CI plan'

function serverURL(raw) {
  const u = new URL(raw)
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]'
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('server must be https')
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error('server must be an origin, with no path')
  }
  return u
}

// timeoutMs is the timeout input in milliseconds, and a note when it had to
// be ignored: a malformed input is no reason to fail the gate.
function timeoutMs(env) {
  const raw = (env.INPUT_TIMEOUT || '').trim()
  if (!raw) return { ms: DEFAULT_TIMEOUT_MS, note: '' }
  const s = Number(raw)
  if (Number.isFinite(s) && s > 0 && s * 1000 <= MAX_TIMEOUT_MS) return { ms: Math.ceil(s * 1000), note: '' }
  return { ms: DEFAULT_TIMEOUT_MS, note: `timeout must be seconds, more than 0 and at most ${MAX_TIMEOUT_MS / 1000}, not "${raw.slice(0, 20)}"; waited ${DEFAULT_TIMEOUT_MS / 1000}` }
}

// request is one HTTP exchange with a connect timeout separate from the
// overall one: a black-holed Owlwatch should cost two seconds, a slow one the
// timeout.
function request(url, { method = 'GET', headers = {}, body } = {}, timeout = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http
    const req = mod.request(url, { method, headers, agent: false }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size > 64 << 10) req.destroy(new Error('response too large'))
        else chunks.push(c)
      })
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    const fail = (why) => req.destroy(new Error(why))
    const connect = setTimeout(() => fail('connect timed out'), Math.min(CONNECT_TIMEOUT_MS, timeout))
    const overall = setTimeout(() => fail('timed out'), timeout)
    req.on('socket', (s) => {
      const connected = () => clearTimeout(connect)
      if (!s.connecting) connected()
      s.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', connected)
    })
    req.on('error', reject)
    req.on('close', () => {
      clearTimeout(connect)
      clearTimeout(overall)
    })
    req.end(body)
  })
}

async function idToken(env, audience, timeout) {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  if (!url || !bearer) throw new Error('no OIDC token: the owlwatch-plan job needs `permissions: { id-token: write }`')
  const u = new URL(url)
  u.searchParams.set('audience', audience)
  const res = await request(u, { headers: { Authorization: `Bearer ${bearer}`, Accept: 'application/json' } }, timeout)
  if (res.status !== 200) throw new Error(`OIDC token request: HTTP ${res.status}`)
  const value = JSON.parse(res.body).value
  if (typeof value !== 'string' || !value) throw new Error('OIDC token request: no token')
  return value
}

// A reason is one line of the log and one cell of the summary.
const MAX_REASON = 500

// parseAnswer reads the server's answer (server.PlanAnswer): `skip`, the job
// ids to leave out, which must be exactly that; `reasons`, why each gated job
// runs or was left out; and `why`, why no job could be judged at all (the
// run is not one Owlwatch leaves anything out of, or nothing offers to),
// each kept only where it reads as one.
function parseAnswer(body) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('Owlwatch\'s answer is not JSON')
  }
  const skip = parsed && parsed.skip
  if (!Array.isArray(skip)) throw new Error('Owlwatch\'s answer has no skip list')
  if (skip.length > MAX_JOBS) throw new Error(`Owlwatch's answer leaves out ${skip.length} jobs, more than a workflow has`)
  for (const id of skip) {
    if (typeof id !== 'string' || !JOB_ID.test(id)) throw new Error(`Owlwatch's answer names a job id that is not one: ${String(JSON.stringify(id)).slice(0, 60)}`)
  }
  // No prototype: a job may be named anything an id allows, `constructor`
  // included, and must not find a reason it was never given.
  const reasons = Object.create(null)
  const r = parsed.reasons
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    for (const [id, why] of Object.entries(r)) {
      if (JOB_ID.test(id) && typeof why === 'string') reasons[id] = why.slice(0, MAX_REASON)
    }
  }
  const because = typeof parsed.why === 'string' ? parsed.why.slice(0, MAX_REASON) : ''
  return { skip: [...new Set(skip)], reasons, because }
}

// ask is one POST /ci/plan (server.CIPlanPath). A failure to connect or a
// 5xx is worth one more try; a refusal or an answer it cannot read is not.
async function ask(server, token, timeout) {
  const body = '{}'
  let res
  try {
    res = await request(new URL('/ci/plan', server), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      body,
    }, timeout)
  } catch (e) {
    e.retry = true
    throw e
  }
  if (res.status !== 200) {
    const e = new Error(`Owlwatch answered HTTP ${res.status}`)
    e.retry = res.status >= 500
    throw e
  }
  return parseAnswer(res.body)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// plan never throws: every failure is an empty skip list with its reason
// (why), so the run runs every job.
async function plan(env, { wait = sleep } = {}) {
  const { ms, note } = timeoutMs(env)
  const everything = (why) => ({ skip: [], reasons: Object.create(null), because: '', why, note })
  let server
  try {
    server = serverURL(env.INPUT_SERVER || DEFAULT_SERVER)
  } catch (e) {
    return everything(e.message)
  }
  let token
  try {
    token = await idToken(env, server.origin, ms)
  } catch (e) {
    return everything(e.message)
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return { ...(await ask(server, token, ms)), why: '', note }
    } catch (e) {
      if (attempt >= 2 || !e.retry) return everything(e.retry ? `Owlwatch unreachable: ${e.message}` : e.message)
      await wait(RETRY_MS)
    }
  }
}

const oneLine = (s) => String(s).replace(/[\r\n%]/g, ' ')
const cell = (s) => String(s).replace(/[|\r\n]/g, ' ')

// log is where the step's workflow commands go: stdout, or a test's buffer.
const stdout = (s) => process.stdout.write(s)

function writeOutputs(env, { skip, reasons, because, why, note }, log = stdout) {
  // Belt and braces: whatever reached here, the output is a JSON array of job
  // ids.
  const ids = Array.isArray(skip) && skip.every((id) => typeof id === 'string' && JOB_ID.test(id)) ? skip : []
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `skip=${JSON.stringify(ids)}\n`)
  if (note) log(`::warning title=${TITLE}::${oneLine(note)}\n`)
  const said = why ? `Every job runs: ${why}`
    : ids.length ? `Leaves out ${ids.join(', ')}`
      : `Every job runs: Owlwatch left nothing out${because ? `: ${because}` : ''}`
  log(`::${why ? 'warning' : 'notice'} title=${TITLE}::${oneLine(said)}\n`)
  // One line per job, each starting with its id, so no reason can begin a
  // workflow command.
  const jobs = [...new Set([...ids, ...Object.keys(reasons || {})])].sort()
  const planOf = (id) => (reasons && reasons[id]) || (ids.includes(id) ? 'left out' : 'runs')
  for (const id of jobs) log(`${id}: ${oneLine(planOf(id))}\n`)
  if (!env.GITHUB_STEP_SUMMARY) return
  const summary = [`### ${TITLE}`, '', cell(said)]
  if (jobs.length) {
    summary.push('', '| Job | Plan |', '|---|---|')
    for (const id of jobs) summary.push(`| \`${id}\` | ${cell(planOf(id))} |`)
  }
  try {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n')
  } catch {
    // The summary is a courtesy; the output is already written.
  }
}

// main always succeeds: a gate that failed would still run every job (each
// gated job's condition says so), but a red step reads as a broken run.
async function main(env = process.env, { log = stdout, ...opts } = {}) {
  let result
  try {
    result = await plan(env, opts)
  } catch (e) {
    result = { skip: [], reasons: Object.create(null), because: '', why: `unexpected error: ${e && e.message}`, note: '' }
  }
  try {
    writeOutputs(env, result, log)
  } catch (e) {
    log(`::warning title=${TITLE}::Every job runs: could not write the output: ${oneLine(e && e.message)}\n`)
  }
  return 0
}

module.exports = { serverURL, timeoutMs, parseAnswer, plan, writeOutputs, main }

if (require.main === module) {
  // Exit as soon as the output is written: an abandoned connection must not
  // hold the step open.
  main().then(() => process.exit(0), () => process.exit(0))
}
