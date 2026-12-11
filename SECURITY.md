# Security policy

## Reporting a vulnerability

Please do **not** open a public issue for a security problem.

Report it privately through GitHub: on this repository, open the **Security** tab and choose
**Report a vulnerability** (private vulnerability reporting). Include:

- what you found and where (file, line, version or commit);
- how to reproduce it;
- what an attacker could do with it.

We aim to acknowledge a report within five working days and to keep you informed until it is fixed.

## Supported versions

Only the latest release of the current major version (`v1`) receives security fixes. Pin a release tag
(`QoT-Solutions/hydra-cli@v1`, or a full commit SHA) in your pipelines.

## Scope

This repository holds the `hydra-results` command line tool, its GitHub Action and its Azure Pipelines
template. The tool reads the CI token only from the environment (`HYDRA_CI_TOKEN`) and never prints it.
Problems in the HYDRA service itself can be reported the same way; they will be passed on.
