# Contributing

Contributions are welcome. Keep pull requests small, focused, and easy to review.

## Prerequisites

- Node.js 24 or later
- npm

## Local setup

```bash
npm ci
npm run build
```

## Checks before opening a PR

Run these checks locally and resolve any failures before pushing:

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

These match the verification steps run in CI. `npm run lint` also enforces layer import boundaries for `src/domain` and `src/application` (see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)).

## Branches and commits

- Branch from `main` using a descriptive prefix such as `feat/`, `fix/`, `docs/`, or `chore/`.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (for example `feat(mcp): ...`, `fix(cli): ...`, `docs: ...`, `test: ...`, `chore: ...`).
- Keep commits small and atomic so each commit covers one logical change.

## Pull requests

- Keep PRs small and focused on a single topic.
- Complete all sections of [.github/pull_request_template.md](.github/pull_request_template.md).
- If you edit the inline setup prompt in `README.md` or `GROKBOT-INSTALL.md`, keep both setup prompt blocks identical. `tests/setup-prompt.test.ts` enforces this.

## Documentation

Project documentation lives in [`docs/`](docs/):

- `docs/MANUAL-SETUP.md` — manual Discord and bridge setup
- `docs/CONFIGURATION.md` — environment variables, JSON config, and webhook settings
- `docs/TUNNELS.md` — public HTTPS tunnel setup
- `docs/DEPLOY.md` — Docker, Railway, and Fly.io deployment
- `docs/MULTI-BOT.md` — multi-bot routing and fallbacks
- `docs/ARCHITECTURE.md` — architecture overview and layer boundaries
- `docs/TROUBLESHOOTING.md` — diagnostics, limits, and caveats

Update the relevant guide when changing user-facing behavior or configuration.

## Secrets and local files

Never commit secrets, tokens, webhook URLs, real Discord IDs, `.env`, or `bots.config.json`. Use placeholder values in documentation, examples, and tests (see `.env.example` and `bots.config.example.json`).

## Security issues

Do not open a public issue or pull request for security vulnerabilities. Follow [SECURITY.md](SECURITY.md) to report them privately.

## Code of conduct

All participation is subject to [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
