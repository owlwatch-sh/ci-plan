# Owlwatch CI plan

Asks Owlwatch which of this run's jobs it can leave out, and outputs them as
`skip`, a JSON array of job ids. Today the one thing that leaves a job out is
reuse on the default branch: when the merge queue's candidate already passed a
job on this exact commit, tree and runner image, main's push run skips it and
Owlwatch posts an `Owlwatch reuse: <job>` check naming the candidate's run.
Design: `docs/glidepath.md`, "The `owlwatch-plan` gate asks over the public
door, and runs everything when it cannot", and `docs/glidepath-reuse.md`.

You don't write this job yourself: the merge queue's setup pull request
(`owlwatch/ci-plan`) adds it, first under `jobs:`, and gates each job it plans:

```yaml
jobs:
  owlwatch-plan:
    # Asks Owlwatch which jobs this run can leave out (.owlwatch.yml, ci:,
    # and a merge queue candidate's run on this commit). When it cannot ask,
    # or this job fails, every job runs.
    runs-on: ubuntu-slim
    timeout-minutes: 5
    permissions:
      id-token: write
    outputs:
      skip: ${{ steps.plan.outputs.skip }}
    steps:
      - id: plan
        uses: owlwatch-sh/ci-plan@v1
  windows:
    if: ${{ !cancelled() && (needs.owlwatch-plan.result != 'success' || !contains(fromJSON(needs.owlwatch-plan.outputs.skip || '[]'), 'windows')) }}
    needs: owlwatch-plan
    runs-on: owlwatch-windows
    steps:
      - run: make test
```

**What it sends.** Nothing but the run's GitHub OIDC token, requested for the
server's origin as its audience (`id-token: write`, the job's only
permission). The token already names the repository, run, attempt, commit, ref
and workflow, and the server answers from it alone, so the action needs no
secret, no checkout and no `contents: read`, and Owlwatch's Apps need no
permission for it. It runs on GitHub's `ubuntu-slim`, never on an Owlwatch
label, so it answers while Owlwatch is down: one short job per run.

**It runs everything when it cannot ask.** No OIDC token (a fork's pull
request), Owlwatch unreachable or refusing, no answer within the timeout, or an
answer that is not a list of job ids: the step logs one warning saying why,
outputs `[]`, and succeeds. A failed ask to connect, or a server error, is
tried once more first; a refusal (4xx) is not. And if the job fails or is
killed anyway, each gated job's condition runs it: only a gate that succeeded
and named the job leaves it out.

**It says why.** The log has one line per gated job, `<job>: reused:
candidate 3's run …` or `<job>: runs: <reason> (…)`, and the step summary the
same as a table. When Owlwatch could judge no job at all (a pull request's
run, no merge queue candidate passed this commit), the notice says why:
`Every job runs: Owlwatch left nothing out: <why>`.

Inputs:

- `server`: the Owlwatch server's public origin, `https://hooks.owlwatch.sh`
  by default. A self-hosted Owlwatch passes its own (its Funnel or proxy).
- `timeout`: seconds to wait for each answer, `10` by default, at most `60`.
  Connecting is allowed 2 s of it.

Output: `skip`, always a JSON array of job-id strings.

## Publishing

The source lives here; the action is published to the public repository
`owlwatch-sh/ci-plan` (GitHub runs an action from another owner only from a
public repository), the same way as the runner picker (`docs/runner-fallback.md`,
P7): copy `actions/ci-plan/` over a clone of `owlwatch-sh/ci-plan`, commit, tag
the next `v1.0.x` and move `v1` to it. It has no dependencies, so there is
nothing to install or bundle. Until it is published, GitHub cannot resolve
`uses: owlwatch-sh/ci-plan@v1`, so the gate job fails before its step runs:
the gated jobs still run, by their conditions, but the run shows the gate red.

Tests: `node --test actions/ci-plan/index.test.js`.
