# CLA Assistant Setup & Governance Runbook (Prepared — Pending Release Activation)

> **Status**: Legal fields in `legal/CLA-Individual-v1.0.md`, `legal/CLA-Entity-v1.0.md`, `LICENSING_FAQ.md`, and `plugin/LICENSING_FAQ.md` are **finalized**.  
> **Remote Activation**: **NOT** yet installed, linked to a Gist, or enforced via GitHub Rulesets. Execute the remote activation steps only during the author-approved public release window (no externally accessible Gist or account-level OAuth grant is created before publication).

## 1. Source-Verified Capabilities & Boundaries of `cla-assistant.io` (SAP Hosted)

Verified directly against `cla-assistant/cla-assistant` (`main`, latest release `v2.13.2`, latest commit `2026-11-05`; live HTTP 200 on `https://cla-assistant.io/` and `https://github.com/apps/cla-assistant`):

- **Maintenance Status**: Active low-frequency maintenance under SAP SE (not archived; note that the separate GitHub Action repo `contributor-assistant/github-action` is officially archived and should not be relied upon as primary automation).
- **Status Check Context**: Reports commit status context `license/cla` (`pending` when any required committer is unsigned; `success` when all checked committers have signed or are allowlisted).
- **Multi-Author PR Handling**:
  - **Supported**: Paginates all commits in a PR and checks each commit's primary author/committer (`commit.author.user || commit.committer.user || commit.author || commit.committer`), reporting `X out of Y committers have signed`. Commits whose email is not linked to a GitHub account are flagged as unknown and keep `license/cla` pending.
  - **Not Natively Supported**: Does **not** parse `Co-authored-by:` trailers in commit messages. For PRs containing `Co-authored-by:` trailers, the maintainer must manually verify that all listed co-authors have signed the applicable CLA before merging (or request separate commits).
- **Individual vs. Entity CLA**:
  - **Individual CLA (`HA-CLA-I`)**: Natively supported via electronic click-through signing in `cla-assistant.io` backed by a GitHub Gist.
  - **Entity CLA (`HA-CLA-E`)**: **Not** natively supported as an online corporate execution workflow. Corporate contributors must have an authorized representative complete `legal/CLA-Entity-v1.0.md` and send the signed copy to `chinjasonlong@proton.me`. After offline verification and private archival, the maintainer may cover authorized corporate accounts via CLA Assistant's `allowListPattern` (explicit GitHub usernames) or `allowListPatternOrgs` (requires corporate contributors' GitHub org membership to be **public**).
- **Permissions & Gist Access Boundary**:
  - **GitHub App (`https://github.com/apps/cla-assistant`)**: Supports single-repository installation scoped strictly to `chinjason101-lang/zhiyin-time-to-think` for PR comments, commit statuses (`license/cla`), and reading PR committers.
  - **Admin Dashboard Login & Gist Reading**: Source (`src/server/src/controller/user.js`, `src/config.js`, `src/server/src/services/cla.js`) shows that admin routes prefer `github-app-auth` (`ghu_` token) while retaining legacy OAuth `admin_scope` (`user:email`, `repo:status`, `read:repo_hook`, `write:repo_hook`, `read:org`, `gist`), and contributor signing routes use minimal `user_scope` (`user:email`). Because GitHub's `gists.get` endpoint does not accept GitHub App installation tokens, `_getGistObject` falls back to the service's generic token if the maintainer's user token is unavailable—meaning the linked CLA Gist must be externally readable by URL (public Gist recommended at release time; note that GitHub Secret Gists are also externally readable by anyone holding the URL).
- **Versioning, Thresholds & Revocation**:
  - **Versioning**: Tracks the linked Gist's revision SHA (`history[0].version`). Updating the Gist creates a new revision and prompts contributors to re-sign on subsequent PRs while preserving older revision records.
  - **Change Thresholds (`minFileChanges` / `minCodeChanges`)**: Leave **unset/disabled** so that no substantive PR bypasses CLA verification based on line count.
  - **Revocation & Backup**: Signees can mark a signature as `revoked_at` in `cla-assistant.io` (blocking future PRs while preserving historical `onDates` records and without affecting irrevocable rights already granted under Harmony CLA §2.1–2.2).
- **Data Storage, Export & Privacy**:
  - Hosted signature records are stored in SAP-managed Azure Europe Cosmos DB (`user`, `userId`, `owner`, `repo`, `repoId`, `gist_url`, `gist_version`, `created_at`, `updated_at`, `revoked_at`, `end_at`, `custom_fields`, `origin`).
  - Export the `.csv` signee archive from the `cla-assistant.io` dashboard after each release or batch of external merges and store it **offline/privately only** (never commit contributor personal data to the public repository).

## 2. Prepared `metadata` File for the Release-Time CLA Gist

At release activation (only after author approval), create a dedicated Gist containing two files:
1. `CLA-Individual-v1.0.md` — exact byte-for-byte copy of `legal/CLA-Individual-v1.0.md`.
2. `metadata` — minimal-data custom fields JSON (no government ID, phone, or physical address):

```json
{
  "name": {
    "title": "Name or Preferred Identifier",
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

## 3. Minimal GitHub Ruleset Configuration Plan (Not Yet Active)

Target repository: `https://github.com/chinjason101-lang/zhiyin-time-to-think` (GitHub Free personal public repository supports Repository Rulesets).

Activate only after the public release push and CLA Assistant linkage are complete:

1. **Install GitHub App**: Install [CLA assistant GitHub App](https://github.com/apps/cla-assistant) with **Only select repositories** -> `chinjason101-lang/zhiyin-time-to-think`.
2. **Link Gist on `cla-assistant.io`**: Sign in, link `chinjason101-lang/zhiyin-time-to-think` to the release CLA Gist, keep `minFileChanges` / `minCodeChanges` unset, and revoke any unneeded legacy OAuth grants afterward (verifying via a test PR that `license/cla` still resolves the public Gist via fallback).
3. **Create Repository Ruleset on `main`** (Settings -> Rules -> Rulesets -> New branch ruleset):
   - **Ruleset Name**: `main-cla-governance`
   - **Enforcement Status**: `Active` (keep `Disabled` or do not create until release activation)
   - **Target Branch**: `Default branch` (`main`)
   - **Bypass List**: Repository admin (`chinjason101-lang`) only — strictly for emergency/maintainer self-commits; **never** bypass to merge unsigned external PRs or to simplify testing.
   - **Rules**:
     - Enable **Require a pull request before merging** (minimum approving reviews: `0` for solo maintainer or `1` if a second reviewer is added; dismiss stale approvals optional).
     - Enable **Require status checks to pass**:
       - Add required check: `license/cla`
       - Expected source / integration: **CLA assistant** (do not leave as "Any source").
     - Enable **Block force pushes** and **Restrict deletions** on `main`.
   - *(Fallback if using Classic Branch Protection instead of Rulesets)*: Protect `main` -> enable **Require status checks to pass before merging** -> select `license/cla` (associated with CLA assistant) -> enable **Do not allow bypassing the above settings** for PRs unless strict solo-maintainer emergency policy is documented.

## 4. Post-Release Live Acceptance Checklist (Not Yet Executed)

- [ ] Open a normal GitHub Issue with a secondary account -> confirm **zero** CLA bot prompts or comments.
- [ ] Open a fork PR from a secondary account -> confirm CLA Assistant comments, sets `license/cla` to `pending`, and GitHub Ruleset blocks merge.
- [ ] Complete electronic signing with the secondary account -> confirm `license/cla` switches to `success` and custom fields (`name`, `email`, `capacity`) are captured.
- [ ] Verify multi-committer PR behavior (2 distinct commit authors in 1 PR -> remains `pending` until both sign) and document manual check for `Co-authored-by:` trailers.
- [ ] Verify Entity CLA offline flow: simulate/document email receipt at `chinjasonlong@proton.me`, private archive entry, and `allowListPattern` / `allowListPatternOrgs` behavior.
- [ ] Export `.csv` from `cla-assistant.io` -> verify `user`, `userId`, `custom_fields`, `created_at`, and `gist_version` are complete; archive privately off-repo.
- [ ] Close and clean up test PRs before public announcement.
