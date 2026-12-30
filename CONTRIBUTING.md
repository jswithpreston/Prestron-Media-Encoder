# Contributing to Prestron Media Encoder

Thank you for your interest in contributing!

## Getting started

### Prerequisites

- Node.js ≥ 22.13 (`.nvmrc` pins 22: run `nvm use`). `node:sqlite` needs 22.5+ and is flag-free from about 22.13.
- FFmpeg ≥ 4.4 with libx265 (`sudo apt install ffmpeg`)
- Git

### Setup

```bash
git clone https://github.com/jswithpreston/Prestron-Media-Encoder.git
cd Prestron-Media-Encoder
nvm use
npm ci   # npm is the package manager; package-lock.json is the lockfile
npm run build
npm test
```

## Development workflow

1. Create a branch from `main`: `git checkout -b feat/your-feature`
2. Make your changes in small, focused commits.
3. Run checks before pushing:

   ```bash
   npm run typecheck
   npm run lint
   npm run format:check
   npm run test:coverage
   ```

   Integration tests (`npm run test:integration`) need FFmpeg; end-to-end terminal tests
   (`npm run test:e2e`) build `dist/` and need the optional `node-pty` dev dependency.

4. Open a pull request against `main`.

## Commit messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add anime profile tuning
fix: correct fps_mode flag for FFmpeg 5.0
test: add recovery integration test
docs: update README troubleshooting section
chore: upgrade vitest to 2.x
refactor: extract argBuilder into pure function
```

## Code style

- TypeScript strict mode (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`).
- ESLint (typescript-eslint strict) + Prettier. Run `npm run format` to auto-fix.
- No business logic in UI components.
- Pure functions for planning and argument building.
- Every new module in `src/core` needs a unit test.

## Adding dependencies

Include a one-line justification in your commit message or PR description. Keep the tree small.

## Milestones

The project is built milestone by milestone. See [docs/roadmap.md](docs/roadmap.md) for what is
planned.

## Changesets

User-visible changes should include a changeset: `npm run changeset`.

## Security

Do not commit secrets, tokens, or API keys. See [SECURITY.md](SECURITY.md) for the
vulnerability disclosure process.
