# hydra-results: send test results from any CI to HYDRA

HYDRA can read the test results your CI pipeline already writes. Each upload becomes a run of the HYDRA
project the token belongs to. HYDRA:

- counts the results in the pass rate;
- classifies and groups the failures;
- uses retries in its flaky-test statistics;
- matches results to the project's test cases.

The runs are listed under **Run › Executions › CI** in HYDRA.

This repository holds three ways to send results. All three run the same CLI:

| What | Use it for |
| --- | --- |
| [`hydra-results.js`](hydra-results.js) | Any CI or a shell: one file, Node 20 or later, no dependencies |
| [`action.yml`](action.yml) | GitHub Actions: `uses: QoT-Solutions/hydra-cli@v1` |
| [`azure/hydra-results.yml`](azure/hydra-results.yml) | Azure Pipelines: a steps template with the CLI embedded |

Licensed under the [MIT licence](LICENSE).

## Formats

The format of each file is detected from its content. Gzip-compressed files (`.gz`) work too.

| Format | Typical file | Produced by |
| --- | --- | --- |
| JUnit XML | `TEST-*.xml`, `junit.xml` | Maven Surefire/Failsafe, Gradle, pytest `--junitxml`, jest-junit, PHPUnit |
| xUnit v2 | `results.xml` | `dotnet test --logger xunit` |
| NUnit 3 | `TestResult.xml` | NUnit 3 console or adapter |
| TRX | `*.trx` | `dotnet test --logger trx`, MSTest / VSTest |
| Robot Framework | `output.xml` | `robot` (RF 4 to 7) |
| TestNG | `testng-results.xml` | TestNG (Maven Surefire writes it next to the JUnit files) |
| Playwright JSON | `results.json` | `npx playwright test --reporter=json` |
| Cucumber JSON | `cucumber.json` | cucumber-jvm or cucumber-js `json` formatter |
| CTRF | `ctrf-report.json` | any CTRF reporter (Jest, Playwright, Cypress, WebdriverIO, pytest, ...) |

### `--format`

`--format` (the `format` input) names the format of the files.

- **`junit`, `xunit`, `nunit` and `trx` are lenient.** A file of another of these four formats is read as
  what it is, and the run gets a warning.
- **`playwright`, `cucumber`, `ctrf`, `robot` and `testng` are strict.** A file of another format is
  refused. The CLI leaves such a file out with a warning and sends the rest.
- **`auto`** (the default) detects each file.

## Set-up

1. **Create a token.** In HYDRA, open the project and go to **Settings › CI integration**. Create a CI
   token; this needs *manage* on Test Management. Copy it: HYDRA shows it only once.
2. **Store it as a secret named `HYDRA_CI_TOKEN`:** a GitHub repository or organisation secret, or an
   Azure Pipelines secret variable. Store HYDRA's address too, for example as a variable `HYDRA_URL`.
3. **Add the upload step after the tests,** set to run even when the tests fail.

The token is read from the environment only. It is never printed, not even in error messages.

## GitHub Actions

```yaml
- name: Upload test results to HYDRA
  if: always()
  uses: QoT-Solutions/hydra-cli@v1
  with:
    url: ${{ vars.HYDRA_URL }}
    token: ${{ secrets.HYDRA_CI_TOKEN }}
    files: |
      **/target/surefire-reports/TEST-*.xml
      playwright-report/results.json
    environment: ci
    # format: auto | junit | xunit | nunit | trx | playwright | cucumber | ctrf | robot | testng
    # wait: "true"           # wait for processing and print the totals
    # fail-on-error: "true"  # fail the step when the upload fails (default: warn only)
    # dry-run: "true"        # list files and formats, send nothing
```

| Input | Required | Meaning |
| --- | --- | --- |
| `url` | yes | HYDRA's address, e.g. `https://hydra.example.com` |
| `token` | yes | The project's CI token: `${{ secrets.HYDRA_CI_TOKEN }}` |
| `files` | yes | Result files or globs, one per line or separated by spaces |
| `format` | no | `auto` (default) or a format word (see [`--format`](#--format)) |
| `run-name` | no | Name of the run (default: workflow and run number) |
| `environment` | no | Environment the tests ran against; the flaky statistics compare runs per environment |
| `timezone` | no | IANA zone of timestamps without an offset in the files (default UTC) |
| `wait` | no | `"true"`: wait until HYDRA has processed the results and print the totals |
| `fail-on-error` | no | `"true"`: fail the step when the upload fails. Default: a warning only |
| `dry-run` | no | `"true"`: list the files and their formats; send nothing (no token needed) |
| `idempotency-key` | no | See [Idempotency](#idempotency) |
| `node-version` | no | Node to install (default `20`; `""` uses the runner's node, which must be 20 or later) |

Outputs: `run-id` (the HYDRA run id of the last upload) and `status` (`QUEUED`, `PROCESSING`, `COMPLETED`
or `FAILED`).

Pin a tag (`@v1`, or `@v1.0.0` for an exact version), or a commit SHA if your organisation requires it.

## Azure Pipelines

**1. Reference this repository.** Azure Pipelines needs a GitHub service connection to read a GitHub
repository, even a public one.

```yaml
resources:
  repositories:
    - repository: hydra
      type: github
      name: QoT-Solutions/hydra-cli
      ref: refs/tags/v1
      endpoint: my-github-connection   # your GitHub service connection

steps:
  - script: mvn -B test
    displayName: Tests

  - template: azure/hydra-results.yml@hydra
    parameters:
      hydraUrl: https://hydra.example.com
      files: '**/surefire-reports/TEST-*.xml'
      environment: ci
      # format: auto
      # wait: true
      # failOnError: true
```

**2. Map the secret.** Store the token as a secret variable named `HYDRA_CI_TOKEN`. The template maps it
into the step; secret variables only reach scripts when they are mapped. If the variable has another name,
pass it as `tokenVariable: MY_SECRET_NAME`.

**3. Without a service connection,** copy `azure/hydra-results.yml` into your repository and use
`- template: ci/hydra-results.yml`. The file is self-contained: the CLI is embedded in it.

Parameters:

- **`hydraUrl` and `files`** are required.
- **The optional parameters** are:
  - `tokenVariable` (default `HYDRA_CI_TOKEN`);
  - `format`, `runName`, `environment` and `timezone`;
  - `wait`, `failOnError` and `dryRun` (booleans);
  - `installNode` (default `true`: installs Node 20);
  - `condition` (default `succeededOrFailed()`).
- **Output variables** `HYDRA_RUN_ID` and `HYDRA_STATUS` are set for later steps.

## Command line (any CI)

```bash
export HYDRA_URL=https://hydra.example.com
export HYDRA_CI_TOKEN=***            # from your CI secret store; never printed
node hydra-results.js "**/TEST-*.xml" playwright-report/results.json --environment staging --wait
```

Before you add the token, check which files are found and how HYDRA will read them. `--dry-run` sends
nothing:

```bash
node hydra-results.js --dry-run "reports/**/*.{xml,json}"
```

| Option | Environment | Meaning |
| --- | --- | --- |
| `<file or glob>...` | `HYDRA_FILES` | Result files. Globs support `*`, `**`, `?` and `{a,b}`; quote them |
| `--url` | `HYDRA_URL` | HYDRA's address (required to upload) |
| | `HYDRA_CI_TOKEN` | The project's CI token (required to upload). `HYDRA_TOKEN` is read when it is not set |
| `--format` | `HYDRA_FORMAT` | `auto` (default), `junit`, `xunit`, `nunit`, `trx`, `playwright`, `cucumber`, `ctrf`, `robot`, `testng` |
| `--run-name` | `HYDRA_RUN_NAME` | Name of the run (default: pipeline and build number) |
| `--environment` | `HYDRA_ENVIRONMENT` | Environment the tests ran against |
| `--timezone` | `HYDRA_TIMEZONE` | IANA zone of timestamps without an offset (JUnit, Robot). Default UTC |
| `--build-id`, `--build-number`, `--branch`, `--commit`, `--pipeline`, `--build-url`, `--provider` | `HYDRA_BUILD_ID`, ... | Override what is detected on GitHub Actions, Azure Pipelines, GitLab CI and Jenkins |
| `--idempotency-key` | `HYDRA_IDEMPOTENCY_KEY` | See [Idempotency](#idempotency) |
| `--wait`, `--wait-timeout <s>` | `HYDRA_WAIT`, `HYDRA_WAIT_TIMEOUT` | Wait until HYDRA has processed the results (default 120 s), then print the totals |
| `--max-attempts <n>` | `HYDRA_MAX_ATTEMPTS` | Attempts on network errors, 429, 503 and other 5xx (default 4) |
| `--soft` | `HYDRA_FAIL_ON_ERROR=false` | Report a failure as a warning and exit 0, including a missing token or address (fork and Dependabot builds have no secrets). A bad option still fails |
| `--dry-run` | | List the files and their detected formats; send nothing |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Done (or, with `--soft`, a failure that was reported as a warning) |
| 2 | Usage: a bad option, or the address or the token is missing |
| 3 | No file matched the files or globs |
| 4 | HYDRA refused the upload, for example a revoked token, a malformed file or a file that is not the `--format`. With `--dry-run`: a file HYDRA would refuse |
| 5 | HYDRA could not be reached: network errors, 429 or 5xx after every retry |
| 6 | `--wait`: HYDRA took the files but could not read them |
| 7 | `--wait`: HYDRA was still processing when the wait ended |

## Behaviour

- **Retries.** Network errors, 429 and 5xx are retried with exponential backoff (1 s, 2 s, 4 s, ..., at
  most 60 s). When HYDRA sends `Retry-After` (on 429, and on 503 when it is busy), the CLI waits that
  long. Other refusals are not retried. A `2xx` answer that is not HYDRA's (for example a proxy's sign-in
  page) counts as a failed attempt.
- **Refusals are explained.** HYDRA refuses a malformed or unrecognised file at once and stores nothing.
  The CLI prints HYDRA's error code, category, message, what to do and the reference id to quote to
  support.
- **Many files.** HYDRA takes up to 20 files in one upload. The CLI sends more files as several uploads.
- **Files HYDRA would refuse are left out.** HYDRA refuses a whole upload when one file cannot be read.
  So a file that is not a result file (say `package.json` matched by `*.json`) is named in a warning and
  not sent. When none of the files is readable, nothing is sent (exit 4).
- **Encodings.** UTF-8 and UTF-16 files are read, with or without a byte-order mark.
- **Timeouts.** Each request waits at most 120 s for an answer, then counts as a failed attempt.
- **The token.**
  - A token with spaces or line breaks is refused before anything is sent.
  - An `http://` address other than localhost gets a warning.
  - The token's value is replaced by `***` in every line the CLI prints.
- **Proxies.** Node's built-in `fetch` does not read `HTTPS_PROXY`. Behind a proxy, run the CLI where
  HYDRA can be reached directly.

## Idempotency

- **Without a key,** HYDRA ignores the same files sent again for the same run (pipeline, build id and build
  number). A retry of a step never counts twice.
- **With `--idempotency-key <key>`,** use one key per run attempt:
  - the same key with the same files is answered as a repeat (`200`, `duplicate: true`), and nothing new is
    stored;
  - the same key with other files is refused (`409 IDEMPOTENCY_CONFLICT`). Use a new key for a corrected
    result, for example `<key>-r2`;
  - with more than 20 files, the CLI sends `<key>-b1`, `<key>-b2`, ..., one key per upload.
- **A refused upload uses nothing up.** After any `4xx` or `5xx`, the same key can be sent again.

## Developing

```bash
node --test test/hydra-results.test.js    # unit tests; no network (fetch is faked)
node build-azure-template.js              # after changing hydra-results.js
```

The Azure template embeds `hydra-results.js`. The tests fail in two cases:

- the template and the script differ;
- the script contains a sequence that Azure would expand: a dollar sign followed by `{{`, `(` or `[`.

Keep the script free of dependencies and runnable on Node 20.
