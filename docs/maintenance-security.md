# Maintenance and security policy

Family Hub handles Home Assistant access and household data. Keep its runtime, build tools, dependencies, GitHub Actions,
and container base images supported and patched. Prefer supported Node.js LTS releases and stable dependency releases;
do not adopt alpha, beta, or release-candidate versions in production workflows.

## Runtime and package manager

- The supported runtime is Node.js 26 LTS. CI, Docker build stages, the production container, and local development use
  the same major line. `node-version: 26` and `node:26-trixie-slim` follow the latest patch release in that line.
- The package manager is npm 12.2.3, recorded in both `package.json` files. CI and Docker install that exact npm version
  before using the lockfiles.
- Recheck the Node.js release schedule regularly. Move to a newer LTS after the app, native dependencies, Docker image,
  Home Assistant integration, and full CI suite pass on it. Do not stay on an end-of-life Node.js line.

## Dependencies and build actions

- Commit `package-lock.json` at the repository root and under `web/`. Use `npm ci` in CI and container builds; change a
  manifest and its lockfile together in a reviewed pull request.
- Dependabot checks npm dependencies, GitHub Actions, and Docker image references weekly with a 7-day release cooldown
  for routine updates (security advisories remain immediate). Review and merge safe updates after the relevant checks
  pass; investigate security advisories promptly and prioritize critical or high severity fixes.
- CI runs `npm audit` for both dependency trees. Fix reported vulnerabilities or document a time-limited, reviewed
  exception with the affected package and mitigation.
- The `Security` workflow (`.github/workflows/security.yml`) runs on pull requests, pushes to `main`, and weekly on
  Monday: CodeQL static analysis for JavaScript/TypeScript, `dependency-review-action` on pull requests, `gitleaks`
  secret scanning, `zizmor` workflow auditing, and a Trivy container scan for fixable HIGH/CRITICAL vulnerabilities.
- Use the newest stable release supported by the complete toolchain. TypeScript stays on the latest TypeScript 6 release
  for now: the current Svelte checker calls TypeScript 7 integration experimental and does not check `.svelte` files
  without an extra content-mapper package. Revisit this when the Svelte integration is stable.
- Svelte currently reports deprecations for existing `class:` directives and `use:` actions. They remain supported in
  the selected stable Svelte release; migrate them before a Svelte major removes them, and do not suppress new warnings.
- Pin third-party GitHub Actions to a full commit SHA and include the upstream release version in a comment. Dependabot
  keeps these immutable pins current.
- Pin the official Node.js container by manifest digest on a supported Debian slim release. Dependabot checks for new
  image digests weekly; merge them only after the CI Docker build passes.

## Review routine

At least monthly, review Dependabot alerts and updates, `npm audit`, Node.js LTS status, GitHub Actions releases, and the
container base image. Check that direct dependency ranges and lockfiles agree and that the deployment instructions name
the supported runtime and package-manager versions.

For runtime, dependency, action, or base-image changes, use a pull request and wait for backend tests, Svelte/TypeScript
checks, production build, E2E and responsive UI checks, dependency audits, and the Docker build before merging. Record
any deliberate compatibility exception here with its owner and next review date.
