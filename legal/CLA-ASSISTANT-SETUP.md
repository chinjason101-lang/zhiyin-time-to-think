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
- **Individual vs. Employer Permission vs. Entity CLA**:
  - **Individual Independent CLA (`HA-CLA-I`)**: Natively supported via electronic click-through signing in `cla-assistant.io` backed by a GitHub Gist when the individual owns all rights to the contribution.
  - **Employed Individual With Written Employer Permission / Waiver**: Only applicable when the employer does not claim ownership (or has provided explicit written permission/waiver); the individual signs `legal/CLA-Individual-v1.0.md` via `cla-assistant.io` and declares written employer approval in the `capacity` field.
  - **Corporate / Employer-Owned CLA (`HA-CLA-E`)**: **Not** natively supported as an online corporate execution workflow. Whenever an employer or legal entity owns or asserts IP over the contribution, an authorized corporate representative **must** execute `legal/CLA-Entity-v1.0.md` and send the signed copy (explicitly listing authorized GitHub accounts) to `chinjasonlong@proton.me`. The maintainer handles corporate authorization via **manual verification -> private offline archival -> explicit per-account allowlist (`allowListPattern`) for only the named GitHub accounts**. Do **not** enable whole-organization allowlisting (`allowListPatternOrgs`) by default.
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
        "I am signing as an individual and own all rights to my contribution (no employer IP claim).",
        "I am an employee with explicit written employer permission/waiver to submit under this Individual CLA (employer-owned contributions require an executed Entity CLA HA-CLA-E)."
      ]
    },
    "required": true
  }
}
```

## 3. Ordered Release-Time Activation & Minimal Ruleset Plan (Not Yet Active)

Target repository: `https://github.com/chinjason101-lang/zhiyin-time-to-think` (GitHub Free personal public repository supports Repository Rulesets).

Execute strictly in the following 5-step order **only after** the author approves official publication and remote push is complete:

1. **Install Single-Repository GitHub App**:
   - Install [CLA assistant GitHub App](https://github.com/apps/cla-assistant) scoped strictly to **Only select repositories** -> `chinjason101-lang/zhiyin-time-to-think` (do not grant account-wide repository access).
2. **Link Finalized CLA Gist**:
   - Create the release CLA Gist containing exact `legal/CLA-Individual-v1.0.md` and the `metadata` JSON above.
   - Sign in to `https://cla-assistant.io/`, link `chinjason101-lang/zhiyin-time-to-think` to that Gist, keep `minFileChanges` / `minCodeChanges` unset (no line-count bypass), and do **not** configure whole-org `allowListPatternOrgs`.
   - Revoke any unnecessary legacy OAuth grants afterward if not required for ongoing checks (verify via Step 3).
3. **Trigger a Real `license/cla` Status via Test PR**:
   - Open a test Fork PR from a secondary GitHub account so CLA Assistant posts its prompt comment and emits a genuine `license/cla` (`pending`) commit status from the `CLA assistant` integration. (Generating a real status check first ensures GitHub Rulesets can select and pin the exact `CLA assistant` source.)
4. **Configure and Activate Minimal Repository Ruleset (Pin Status Source)**:
   - On `main` (Settings -> Rules -> Rulesets -> New branch ruleset):
     - **Ruleset Name**: `main-cla-governance`
     - **Target Branch**: `Default branch` (`main`)
     - **Bypass List**: Repository owner (`chinjason101-lang`) only — strictly for emergency/maintainer self-commits; **never** bypass to merge unsigned external PRs or to simplify testing.
     - **Rules**:
       - Enable **Require a pull request before merging** (minimum approving reviews: `0` for solo maintainer or `1` if a second reviewer is added).
       - Enable **Require status checks to pass**, add `license/cla`, and lock expected source strictly to **CLA assistant** (never leave as "Any source").
       - Enable **Block force pushes** and **Restrict deletions**.
     - Switch Enforcement Status to `Active`.
   - *(Fallback if using Classic Branch Protection)*: Protect `main` -> enable **Require status checks to pass before merging** -> select `license/cla` (associated with CLA assistant) -> keep PR bypass closed for external PRs.
5. **Live Verify Unsigned Blocking & Signed Unblocking**:
   - Confirm the unsigned test Fork PR is **blocked** from merging by the active Ruleset while `license/cla` is `pending`.
   - Complete electronic signing with the secondary account and confirm `license/cla` turns `success` and the merge block clears.

## 4. Post-Release Live Acceptance Checklist (Not Yet Executed)

- [ ] Step 1–2 completed: single-repo GitHub App installed, finalized CLA Gist linked, `minFileChanges`/`minCodeChanges` unset, `allowListPatternOrgs` unused.
- [ ] Step 3–4 completed: test Fork PR generated real `license/cla` status, and `main-cla-governance` Ruleset activated with source pinned to `CLA assistant`.
- [ ] Step 5 completed: unsigned test Fork PR hard-blocked; after signing, `license/cla` flips to `success` and unblocks merge.
- [ ] Normal GitHub Issue opened with secondary account -> **zero** CLA bot comments.
- [ ] Multi-committer PR verified (2 distinct commit authors in 1 PR -> stays `pending` until both sign) and manual verification documented for `Co-authored-by:` trailers.
- [ ] Entity CLA offline flow verified: email receipt at `chinjasonlong@proton.me`, private archive entry, and explicit per-account `allowListPattern` entry (without whole-organization allowlisting).
- [ ] `.csv` exported from `cla-assistant.io` -> verified fields (`user`, `userId`, `custom_fields`, `created_at`, `gist_version`) and archived privately off-repo.
- [ ] Test PRs closed and cleaned up before public announcement.
