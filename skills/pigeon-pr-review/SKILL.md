---
name: pigeon-pr-review
description: Use when preparing, opening, or following up on a Pigeon pull request. Produces a reviewer-first summary, a truthful test matrix, and screenshot evidence for visible UI changes.
---

# Pigeon pull-request review

Use this skill for changes in `NolanFoster/pigeon` that are ready for review or need PR follow-up. Pigeon includes a browser app, Cloudflare Worker/Rust WASM service, and a local JS bridge; report checks for the affected layer rather than implying one command covers the whole project.

## Prepare the change

- Confirm the repository, branch, base branch, and working tree before editing or publishing. Inspect the relevant code, `README.md`, `package.json`, `.github/workflows/`, and `Cargo.toml` as appropriate. Keep a PR focused on one purpose.
- Self-review the final diff for scope, secrets, local/generated files, and regressions. Summarize the intent and behavior in plain language; name the files or review order that matter most and describe risks, rollout/rollback, and open questions.
- Use the repository's `.github/PULL_REQUEST_TEMPLATE.md`. Its test table is an at-a-glance report: record exact commands/environment and actual outcomes for unit, integration, build, local smoke, browser/E2E, and relevant accessibility/responsive checks. Mark a level `NOT RUN — reason` instead of implying it passed.

## Pigeon verification commands

Run the checks matching the changed files and use the workflow files for CI's authoritative list. Current frontend commands at the repository root include:

```sh
npm ci
npm run lint
npm run test:unit
npm run test:e2e
```

The E2E configuration starts local Wrangler on `http://localhost:8787` and applies the D1 migrations first. E2E runs Chromium; install its browser dependencies as described in `.github/workflows/e2e.yml` when needed. For Rust/Worker changes, inspect `Cargo.toml` and the Rust/Worker workflow, then run focused tests (for example `cargo test --locked`) and a WASM/Worker build check. `./build.sh` provisions the `wasm32-unknown-unknown` target and pinned `worker-build` 0.8.1 before building; inspect it first and report if those prerequisites or network access are unavailable. For bridge-only changes, run the bridge's tests and lint checks found in its local manifest/workflow. Do not call `npm run lint` or the frontend suite a Rust or bridge test.

For a local UI smoke run, use the dev server configured by the repository (`npx wrangler d1 migrations apply DB --local && npx wrangler dev`, with the required local configuration); note the route, browser, viewport, and meaningful interactions exercised. Follow the README for any environment setup. Never include production credentials or real private-topic content in screenshots or logs.

## Screenshot evidence for visible UI changes

- Add screenshots to the PR body or a supported GitHub artifact when a change affects visible UI or interaction. Show the changed state; add a before image from the base version when a trustworthy comparison is possible.
- Keep the route, sample state, theme, zoom, and viewport comparable. Capture desktop and narrow/mobile dimensions for responsive changes, and list viewport sizes in CSS pixels. For behavior changes, show the key state or outcome.
- Use accurate alt text/captions, and mask identifying, private, or secret content. Never fabricate or alter evidence to imply a successful test.
- For a change without visible UI impact, state “Not applicable — no visible UI change.” Screenshots do not replace unit/integration/E2E, keyboard, or accessibility checks.

## Follow up after opening

Inspect and monitor GitHub check runs and review threads/comments. When a check fails or feedback is actionable, reproduce it, make a focused fix, rerun its relevant tests/build/smoke, and reply with what changed and evidence. Ask for clarification where the comment depends on product or protocol intent. Keep blocking feedback unresolved until it is fixed or the maintainers explicitly accept the documented risk. Do not merge without explicit authorization; if authorized, wait for all required checks to pass and blocking comments to be resolved.

## Review-ready checklist

- [ ] Clear title, purpose, user impact, and issue/discussion link where available.
- [ ] Reviewer focus and important files are named; risk/rollout details are included.
- [ ] Test matrix reflects commands actually run; each skipped level has a reason.
- [ ] UI changes include comparable screenshot evidence and relevant viewport/keyboard/accessibility checks.
- [ ] Final diff is scoped and free of secrets, private content, and accidental generated files.

## References

- [GitHub: Helping others review your changes](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/getting-started/helping-others-review-your-changes)
- [GitHub: Creating a pull request template](https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/creating-a-pull-request-template-for-your-repository)
- [GitHub: Pull request artifacts](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts)
- [Playwright: Screenshots](https://playwright.dev/docs/screenshots)
