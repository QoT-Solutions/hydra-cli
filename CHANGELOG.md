# Changelog

All notable changes to `hydra-results`, the GitHub Action and the Azure Pipelines template are listed here.
Versions follow [Semantic Versioning](https://semver.org/). The `v1` tag always points at the latest 1.x release.

## [1.0.0] - 2026-12-07

First public release.

### Added

- `hydra-results.js`: one file, Node 20 or later, no dependencies. Uploads JUnit XML, xUnit v2, NUnit 3, TRX,
  Robot Framework `output.xml`, TestNG `testng-results.xml`, Playwright JSON, Cucumber JSON and CTRF files
  (gzip too) to HYDRA with a project CI token.
- Format detection per file, `--format` override, `--dry-run`, `--wait`, `--soft`, retries with backoff that
  honour `Retry-After`, and CI metadata detected on GitHub Actions, Azure Pipelines, GitLab CI and Jenkins.
- More than 20 files are sent as several uploads; with `--idempotency-key <key>` each upload gets
  `<key>-b1`, `<key>-b2`, ...
- GitHub Actions composite action (`uses: QoT-Solutions/hydra-cli@v1`).
- Azure Pipelines steps template (`azure/hydra-results.yml`) with the CLI embedded.
- The token is read from the environment only and is never printed (also replaced if a server answer
  contains it). UTF-16 result files are read. A `2xx` answer that is not HYDRA's (a proxy page) counts as a
  failed attempt.
