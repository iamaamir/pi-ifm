# Changelog

Based on [Keep a Changelog](https://keepachangelog.com).

<!--
Templates:

    ## [Unreleased]

    ### Added

    ### Changed

    ### Fixed

    ### Removed

    ## [X.Y.Z] - 1970-01-01

    ### Added

    ### Changed

    ### Fixed

    ### Removed
-->

## [Unreleased]

### Added

### Changed

- The GitHub Actions workflow was hardened: renamed `ci.yml` to `checks.yml`, bumped `actions/checkout` and `actions/setup-node` to v7, and dropped the Bun setup step

### Fixed

### Removed

## [0.2.0] - 2026-10-17

### Added

### Changed

### Fixed

- `repository.url` in `package.json` now points at `github.com/iamaamir/pi-ifm` instead of a wrong repository

### Removed

## [0.1.0] - 2026-10-17

### Added

- IFM provider for pi: registers chat models discovered from `GET /v1/models`, with native `IFM_API_KEY`/`IFM_API_TOKEN` auth and OpenAI-compatible streaming
- `/ifm` command with `status` (auth status plus catalog source: live, cached, or none) and `refresh` (force a model catalog refresh) subcommands
- `/ifm config` subcommand to view, set, and reset the IFM base URL interactively, with autocomplete for all `/ifm` subcommands
- Configurable base URL through `IFM_BASE_URL`, persisted config, or `/ifm config`, defaulting to `https://api.ifm.ai/v1`
- Chat-capability probing for discovered models: a minimal `/chat/completions` probe per model, cached per process for 10 minutes (`IFM_PROBE_CACHE_TTL_MS`) and spaced at least 350ms apart (`IFM_PROBE_MIN_INTERVAL_MS`)
- Hosted API contract support: top-level `reasoning_effort` (Pi's default `medium` maps to IFM `low`), SSE stream repair, context-overflow handling, session affinity, auth token support, and per-model metadata with conservative defaults
- Test suite covering provider streaming, tool results, cancellation, and error paths
- Biome formatting and linting (including strict TypeScript rules) plus a GitHub Actions workflow running lint, typecheck, and tests

### Changed

### Fixed

- README claims corrected and install instructions fixed

### Removed

[Unreleased]: https://github.com/iamaamir/pi-ifm/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/iamaamir/pi-ifm/releases/tag/v0.2.0
[0.1.0]: https://github.com/iamaamir/pi-ifm/releases/tag/v0.1.0
