# RattleCheck for Supabase Migrations

Check a Supabase pull request for database permission mistakes before merge. For example, a directory can be public by design while a table-wide read grant also exposes a private email column. [See the before-and-after example](https://chaseakub.github.io/rattlecheck/column-permissions/).

## Install

Save this as `.github/workflows/rattlecheck.yml`. The job reads the PR head’s migration history and shows the exact file and line for each finding with a known location.

```yaml
name: RattleCheck
on: pull_request
permissions: { contents: read, pull-requests: write }
concurrency: { group: 'rattlecheck-${{ github.event.pull_request.number }}', cancel-in-progress: true }
jobs:
  rattlecheck:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          persist-credentials: false
      - uses: chaseakub/rattlecheck-action@v1
```

[Download the workflow](./examples/rattlecheck.yml) · [RattleCheck CLI and rules](https://github.com/chaseakub/rattlecheck)

## Read the result

RattleCheck posts one summary comment when it first finds an issue. Later pushes update that comment. Once all findings are resolved, it updates the same comment to all clear. A clean first scan stays quiet. The job summary and annotations remain available when a fork’s token has read-only access.

| Input | Default | Meaning |
| --- | --- | --- |
| `working-directory` | `.` | Project folder relative to the checkout. |
| `migrations-path` | `supabase/migrations` | Directory of ordered SQL files relative to that project. |
| `fail-on` | `high` | Fail on findings at or above `high`, `medium` or `low`. `none` reports findings without failing the severity gate. |
| `comment-on-pr` | `true` | Set to `false` for annotations and job summaries only. That configuration needs only `contents: read`. |
| `github-token` | `${{ github.token }}` | Token used to update the PR comment or read a missing head commit. |

Critical and high scanner findings count as high. Scanner warnings count as medium. A missing migration directory, invalid report, or scan with no reviewable objects fails at every threshold. `total-findings` and `high-count` are counts from a completed scan. `passed` is `true` when coverage and the configured threshold both pass.

The Action bundles its JavaScript dependencies and downloads the latest stable scanner from npm in an isolated runner directory. No project install or production credentials are needed. See a [broad table grant](https://github.com/chaseakub/rattlecheck/actions/runs/45845966343) and the [same migration after narrowing the grant](https://github.com/chaseakub/rattlecheck/actions/runs/45846092556).

For an existing project, the [migration PR action](./review-pr/action.yml) compares the proposed merge to its base with one scanner install. The default is `rattlecheck@latest`. To keep the scanner fixed between runs, set the `rattlecheck-version` input to an exact stable npm version and pin the Action to its full commit SHA. The Action checks out the PR itself and annotates new or worsened high and critical findings. Its inputs support a separate migration history or extra migrations that an installer copies onto the main history.

If you used this on an open migration PR, [tell us whether it changed what you shipped](https://github.com/chaseakub/rattlecheck/issues/new?template=migration-review.yml).
