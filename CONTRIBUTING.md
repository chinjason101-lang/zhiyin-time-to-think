# Contributing to Zhiyin · Time to Think

Thank you for your interest in **Zhiyin · Time to Think** (`dsh-video-v2`)!

## 1. Issues, Bug Reports & Feature Ideas (No CLA Required)

Opening an Issue, reporting a bug, asking a question, or suggesting a feature does **not** require signing a Contributor License Agreement (CLA).

## 2. Pull Requests & Contributor License Agreement (CLA)

Because Zhiyin's original code is Source Available (`SUL-1.0`) and the maintainer preserves the right to offer commercial licenses or standalone commercial editions in the future, **all substantive code, test, script, and documentation Pull Requests require a signed CLA before merging**:

- **Individual Independent Contributors**: If you own all rights to your contribution and no employer or legal entity claims IP over it, sign the [Harmony Individual CLA v1.0 (Option Five)](./legal/CLA-Individual-v1.0.md) electronically via **CLA Assistant** when prompted on your PR.
- **Employed Individuals (With Written Employer Permission / Waiver)**: If you are employed and your employer does **not** own or has explicitly waived rights to your contribution, obtain explicit written employer permission/waiver first, then sign the [Harmony Individual CLA v1.0 (Option Five)](./legal/CLA-Individual-v1.0.md) via **CLA Assistant** and select the corresponding capacity option.
- **Corporate / Employer-Owned Contributions (Entity CLA Required)**: If a legal entity or employer owns or asserts rights to your contribution (or you are submitting on behalf of an employer), an authorized corporate representative **must** execute the [Harmony Entity CLA v1.0 (Option Five)](./legal/CLA-Entity-v1.0.md) and send the signed copy (listing the specific authorized GitHub accounts) to `chinjasonlong@proton.me`. After manual verification and private archival, the maintainer covers only those explicitly authorized GitHub accounts (whole GitHub organizations are **not** allowlisted by default).
- **Trivial typo fixes**: If you prefer not to sign a CLA for a single-word typo fix, please report it in an Issue and the maintainer will apply the fix directly.

### Key Rights & Boundaries
- **You keep your copyright**: Our CLA is a non-exclusive license grant, **not** a copyright assignment.
- **Voluntary & uncompensated**: Ordinary community contributions are voluntary and do not automatically create any right to wages, royalties, equity, or revenue sharing.
- **Submission-date protection (Harmony Option Five)**: While the maintainer may sublicense contributions under commercial or proprietary terms, the maintainer also agrees to continue licensing incorporated contributions under the repository's submission-date license (`SUL-1.0`).
- **Separate from review**: Signing a CLA does **not** equate to code quality approval or acceptance of a Pull Request.

## 3. Third-Party Code & Employer Authorization (`[NONOWNER_INSTRUCTIONS]`)

Signing a CLA does **not** replace code quality review or provenance review:
1. Do **not** copy or vendor third-party code without declaring its exact source URL, copyright holder, and license in your PR description.
2. Never introduce copyleft (`GPL`, `AGPL`, `LGPL` statically linked) or commercially restricted libraries into Zhiyin's core plugin or native ASR build (in particular, do not enable `espeak-ng` or `fdk-aac`).
3. Confirm that submitting the PR does not violate any agreement with your employer or any third party.

## 4. AI-Assisted Contributions Policy

AI coding assistants are permitted under the following accountability rules:
1. **Human responsibility only**: Autonomous AI agents must not open PRs or sign the CLA on their own. A named human contributor must review, test, understand, and take full legal and technical responsibility for every line submitted.
2. **Disclosure**: Disclose AI assistance in the PR template.
3. **License & provenance hygiene**: Confirm that the AI tool's terms do not restrict output compatibility with `SUL-1.0` and commercial sublicensing, and verify that no copyrighted third-party code was copied verbatim without compatible license and attribution.

## 5. Development & Local Verification

Run the portable test suite before opening a PR:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/run-tests.ps1
```

Please keep changes minimal, preserve all security boundaries in [`SECURITY.md`](./SECURITY.md), and never commit credentials, API keys, cookies, or personal paths.
