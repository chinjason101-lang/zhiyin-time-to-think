# CLA Assistant Setup & Verification Runbook (Pending Author Authorization)

> **Status**: Prepared locally; **NOT** yet installed or authorized on GitHub. Execute these steps only after the author finalizes the `<PENDING_...>` fields in `legal/CLA-Individual-v1.0.md` and `legal/CLA-Entity-v1.0.md` and approves remote repository setup.

## 1. Source-Verified Capabilities of `cla-assistant.io` (SAP Hosted)

Verified directly from `cla-assistant/cla-assistant` (`v2.13.2`, active maintenance as of 2026-11):
- **Status check context**: `license/cla` (`pending` when unsigned, `success` when all PR committers signed).
- **Multi-contributor PR check**: Inspects all committers on the PR and reports `X out of Y committers have signed`.
- **Personal public repo & GitHub App**: Source implements `getUserInstallation`, `getRepoInstallation`, and `getOrgInstallation` via `@octokit/auth-app`; install the **CLA assistant GitHub App** scoped strictly to `chinjason101-lang/zhiyin-time-to-think` rather than retaining broad legacy OAuth scopes.
- **Versioning & Re-signing**: CLA text is stored in a GitHub Gist; updating the Gist creates a new revision and automatically prompts contributors to re-sign on new PRs while retaining prior Gist revision history.
- **Custom Fields (Individual vs. Employer Disclosure)**: Add a second file named `metadata` to the same Gist to collect full name, email, and individual vs. employer confirmation.
- **Entity CLA (`HA-CLA-E`) workflow**: Corporate contributors execute `legal/CLA-Entity-v1.0.md` offline/by email with the maintainer; authorized corporate committers are either covered via CLA Assistant's corporate/whitelist flow or manually verified and logged in the maintainer's offline CLA archive.
- **Export & Backup**: CLA Assistant provides CSV export of all signees per Gist revision. Export and archive the CSV locally (never in the public repo) after each release or batch of external merges.

## 2. Recommended `metadata` File for the CLA Gist

Create a public GitHub Gist with two files:
1. `CLA-Individual-v1.0.md` — exact finalized text from `legal/CLA-Individual-v1.0.md`.
2. `metadata`:

```json
{
  "name": {
    "title": "Full Name",
    "type": "string",
    "githubKey": "name",
    "required": true
  },
  "email": {
    "title": "Email Address",
    "type": "string",
    "githubKey": "email",
    "required": true
  },
  "capacity": {
    "title": "Signing Capacity",
    "type": {
      "enum": [
        "I am signing as an individual and own all rights to my contribution.",
        "I have employer written permission or my employer has executed the Entity CLA (HA-CLA-E)."
      ]
    },
    "required": true
  }
}
```

## 3. GitHub Ruleset / Branch Protection Configuration (Pending Authorization)

On `https://github.com/chinjason101-lang/zhiyin-time-to-think` (GitHub Free personal public repository supports Repository Rulesets):
1. Install [CLA assistant GitHub App](https://github.com/apps/cla-assistant) scoped **only** to `zhiyin-time-to-think` (revoke any broad legacy OAuth app grants if unused after initial Gist linkage—note: verify whether Gist reading requires temporary login on `cla-assistant.io`).
2. Link `chinjason101-lang/zhiyin-time-to-think` to the CLA Gist on `https://cla-assistant.io`.
3. Create a Repository Ruleset targeting `main`:
   - Enable **Require a pull request before merging** (or require status checks on PR merges).
   - Enable **Require status checks to pass** and add `license/cla` with expected source set to **CLA assistant** (avoid accepting arbitrary check sources).
   - Restrict bypass list strictly to the repository owner (and document that owner bypass must never merge unsigned external PRs).

## 4. End-to-End Acceptance Checklist (To Run Only After Author Approves Remote Setup)

- [ ] Open a normal GitHub Issue with a test account -> verify **zero** CLA bot comments.
- [ ] Open a test Fork PR from a secondary GitHub account -> verify CLA Assistant posts prompt comment and sets `license/cla` to `pending`, and GitHub blocks merge.
- [ ] Click through and sign the CLA with the test account -> verify `license/cla` turns `success`.
- [ ] Export CSV from `cla-assistant.io` -> verify GitHub username, user ID, custom fields, timestamp, and Gist revision are recorded accurately.
- [ ] Edit the Gist (test revision bump) and open a second test PR -> verify re-signing is requested while old revision signees remain preserved in CSV history.
- [ ] Verify multi-committer PR behavior (2 authors in 1 PR -> stays `pending` until both sign).
- [ ] Close and discard test PRs before public announcement.
