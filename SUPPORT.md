# Support

AI Dev Team is an as-is research release, not a supported Borge Labs product.
There is no support SLA, guaranteed response time, hosted service, or committed
roadmap. Issues and pull requests may go unanswered, and repository issue
tracking may be disabled when maintainer capacity is unavailable.

## Getting help

Before opening a public report:

1. Read the [quick start](README.md#quick-start-no-model-account-required) and
   [threat model](docs/threat-model.md).
2. Reproduce with `AI_DEV_TEAM_ENGINE=mock` when possible.
3. Run `pnpm typecheck`, `pnpm build`, and `pnpm test` from a clean install.
4. Remove credentials, private repository names, prompts, patches, and customer data.

A useful report includes the release or commit, operating system, Node/pnpm or
Docker versions, redacted configuration, exact command, expected result, and
minimal logs. Community members are welcome to help one another, maintain
forks, and submit focused pull requests.

## Security reports

Do not open a public issue for a suspected vulnerability. Follow
[SECURITY.md](SECURITY.md) and use GitHub private vulnerability reporting.
Security fixes are handled on a best-effort basis; publishing this policy does
not create a response or remediation commitment.

## Commercial and deployment support

Borge Labs does not currently offer deployment, integration, model-selection,
or operational support for this repository. If that changes, it will be stated
on the [Borge Labs website](https://borge-labs.no), not implied by repository
activity.
