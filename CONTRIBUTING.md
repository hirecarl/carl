# Contributing to Carl

Thanks for helping. Carl is built in the open, and every line is meant to be read.

## Before you start

- Follow the [code of conduct](CODE_OF_CONDUCT.md).
- Read [the v0.1 scope](docs/SCOPE.md) and the [architecture decisions](docs/adr/README.md). A change that reverses a decision needs a new ADR first.
- For anything bigger than a small fix, open an issue to agree on the approach.

## Setup

You need Node 22.22 or newer and pnpm (`corepack enable`).

```bash
pnpm install
pnpm check
```

`pnpm check` runs everything CI runs: format check, typecheck, lint, tests, duplicate-code detection (jscpd), unused-code detection (knip), package boundary checks (dependency-cruiser) and a check that every ADR is listed in `docs/adr/README.md`. It must pass before you open a pull request.

## Rules

These are enforced by tooling ([ADR 0021](docs/adr/0021-engineering-rules-and-quality-gates.md)):

- TypeScript strict. No `any`, no `as` casts outside tests, no non-null assertions. Parse every external input with zod.
- Imports at the top of the file, `import type` for types, no dynamic `import()`.
- Shared logic lives in `packages/*`. Apps import only from packages, and `packages/core` imports no other Carl package.
- Money is integer micro-USD. Never log message text, prompts, keys or tokens.
- Add or update tests with every change. `metering` and `billing` keep at least 90% coverage.

## Commits and pull requests

- One branch per change, [Conventional Commits](https://www.conventionalcommits.org/) (`feat(slack): …`, `fix(metering): …`), small reviewable commits.
- Add a changeset (`pnpm changeset`) for user-facing changes.
- Sign off your commits (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/). Contributions are accepted under the FSL-1.1-ALv2 license ([ADR 0001](docs/adr/0001-license.md)).
- Never commit secrets. Local secrets go in `.dev.vars`, which is git-ignored; `.dev.vars.example` lists the names.

## Releases

Carl uses [semantic versioning](https://semver.org/) and [Changesets](https://github.com/changesets/changesets). A changeset names the affected packages, the bump type and the line that goes in the changelog.

To cut a release, a maintainer:

1. Creates a branch from an up-to-date `main`.
2. Runs `pnpm changeset version`. This consumes the files in `.changeset/`, bumps package versions and writes a `CHANGELOG.md` in each released package.
3. Reviews the diff, runs `pnpm check`, and opens a pull request.

All packages are private: nothing is published to npm, and this step creates no git tags.

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## Preset connector checks

Run `pnpm check:presets` to check the live MCP endpoints and OAuth metadata.
Pass preset names to narrow the run, for example `pnpm check:presets apollo-io linear`.
If a preset reports `broken`, rerun it and compare the vendor's current OAuth
metadata with the preset's sign-in settings. Retry `unreachable` warnings once
the vendor or network recovers. The check fails if any preset is broken or
every preset is unreachable.
