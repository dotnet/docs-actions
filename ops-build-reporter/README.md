# OPS build reporting

Use the **direct status publisher** for preview links and optional diagnostic annotations. It runs from trusted default-branch configuration and retrieves OPS reports directly from an API-verified service status. It never consumes PR workflow artifacts or checks out PR code.

Keep required validation separate: `status-checker` fails on OPS errors, failures, and warning-only success. Suggestions alone pass. The publisher's annotation check is **neutral**, not a merge gate.

## Migration to direct publication

First land and package the implementation in docs-actions. Replace each `REVIEWED_RELEASE_SHA` below with the full reviewed release commit containing the new action. These examples are templates, not deployable references until that release exists.

### Publisher: `.github/workflows/ops-build-publisher.yml`

Merge this workflow into the consuming repository's **default branch**. GitHub delivers `status` events only to workflows present there. Use `github.event.sha`, not `github.sha` (the default-branch commit).

```yaml
name: Publish OPS build report
on: status
permissions:
  statuses: read
  pull-requests: write
  checks: write
jobs:
  publish:
    if: >-
      github.event.context == 'OpenPublishing.Build' &&
      contains(fromJSON('["success","failure","error"]'), github.event.state)
    runs-on: ubuntu-latest
    timeout-minutes: 10
    concurrency:
      group: ops-status-publish-${{ github.repository }}
      cancel-in-progress: false
    steps:
      - uses: dotnet/docs-actions/ops-build-reporter/status@REVIEWED_RELEASE_SHA
        with:
          repo_token: ${{ github.token }}
          expected_context: OpenPublishing.Build
          annotate_file_warnings: true
          collapsible_after: 12
          max_row_count: 50
```

The OPS service account `learn-build-service-prod[bot]` uses numeric creator ID `113403604` across repositories. The shared `OPS_CREATOR_ID` constant defines this trusted identity for collection, publication, and required validation; callers cannot override it. Context alone is not authentication.

No Actions read, contents write, statuses write, OIDC credentials, PATs, or repository secrets are needed. Do not check out PR code, download PR artifacts, restore PR-controlled caches, or inherit secrets into this workflow. Hosted runners are ephemeral; retain fork-workflow approval policies and do not enable fork write tokens or secrets.

Alternatively, call `.github/workflows/ops-build-status-publish.yml` pinned to a reviewed workflow SHA. Pass `implementation_sha` (a full reviewed commit in dotnet/docs-actions) and optional annotation/table settings. That reusable workflow validates the SHA, then checks out **only dotnet/docs-actions at that immutable SHA**, with checkout itself pinned and credential persistence disabled. It additionally requires `contents: read` for this checkout; the direct action above avoids checkout entirely. No PR repository, branch, cache, artifact, or run ID selects its implementation.

### Preserve required validation

Keep the existing required workflow and job names so branch protection/rulesets continue to enforce them. Update its action reference to the same reviewed release and configure its trusted identity:

```yaml
on: [pull_request]
permissions:
  statuses: read
jobs:
  build_warnings:
    name: Look for build warnings
    runs-on: ubuntu-latest
    timeout-minutes: 65
    steps:
      - uses: dotnet/docs-actions/status-checker@REVIEWED_RELEASE_SHA
        with:
          repo_token: ${{ github.token }}
```

If required validation currently lives in the legacy reusable producer, retain an equivalent required job when retiring that collector and explicitly preserve its required-check identity. Do not remove required validation or substitute the neutral annotation check.

### Cutover and rollback

Run a read-only default-branch canary against genuine OPS events before enabling writes: call the **direct action** with `dry_run: true` and only `statuses: read` plus `pull-requests: read`. This verifies authorization, retrieval, parsing, PR identity, and body rendering without PR updates or any Checks API operations. The reusable production workflow intentionally requests write permissions; use the direct action for the read-only canary. Verify event delivery for fork PRs, creator identity, report access/redirects, endpoint permissions, supported HTML layout, and head-versus-merge SHA behavior. Exercise publication in a test repository with warnings, failures/errors, no previews, a push during retrieval, and an OPS rerun on the same SHA.

Switch off the old `workflow_run` writer in the same coordinated change that enables the new writer. Never leave both active. Remove the artifact-only collector once direct publication is proven, keeping the required warning check intact. This repository does not change consumer workflows, repository settings, or branch protection automatically.

To roll back, disable the new writer and retain read-only required CI. Do not restore privileged execution of PR code. Live canary/test-repository checks cannot be established by local unit tests and remain rollout requirements.

## Publication contract and trust boundary

The action validates the event type, base repository name/ID, head SHA, exact context, terminal state, and positive status ID. It paginates statuses for the event SHA in the base repository, requires the exact API status to match the event's context/state/URL and trusted numeric creator ID, and selects the newest trusted status by ID. A newer pending, failed, or successful status supersedes an older event.

PR numbers never come from the report or status branch names. Commit-to-PR associations are supplemented by paginated open-PR enumeration because fork associations can be absent or incomplete. Every eligible PR must have the exact tested current head SHA and expected base repository; multiple eligible PRs receive separate verified publications.

Publication is serialized repository-wide (stronger than per PR), with `cancel-in-progress: false` so a new event does not cancel a partially uploaded annotation batch. Status and PR identity are rechecked immediately before each write. Duplicate completed annotation publications are skipped by PR/status identity; an interrupted attempt can be retried by cancelling its partial check and recreating the complete batch. Out-of-order/superseded events are skipped explicitly. GitHub concurrency does not guarantee queue order or retain every pending event: if the newest event is displaced, rerun that event's workflow after the queue settles.

Only the API-verified report URL is fetched. Every redirect must use HTTPS on the exact `buildapi.docs.microsoft.com` host, without URL credentials or nondefault ports. No GitHub token or other authorization headers are sent to OPS. Downloads have a 10 MiB size cap, five-redirect limit, and 30-second overall budget, including slow/trickling responses. HTTP errors, premature responses, malformed rows, and unsupported layouts fail explicitly.

HTML is parsed with parse5, without executing scripts or loading resources. The complete Severity/File/Message diagnostic table takes precedence over abbreviated File/Status/Details summaries; HTML's legally omitted row end tags and entity decoding are supported. Recognized empty diagnostic tables are valid empty reports; arbitrary HTML is not. Unsupported file/line locations remain non-inline diagnostics rather than disappearing.

Genuine sampled reports expose `Git Commit` and `Git Repository (Branch)` metadata. When present, commit text/link identities must agree with the verified status SHA, and the source repository must match the API-verified PR head repository (including forks). Contradictory or malformed metadata fails explicitly. No documented, cryptographic repository/SHA/build-identity contract has been verified: these additional consistency checks do **not** make an allowlisted hostname cryptographic report-to-commit binding. Report text, paths, preview URLs, and HTML remain untrusted. They are never executed; structured fields are bounded and validated, and Markdown text is escaped. Previews are restricted to `review.learn.microsoft.com` and `review.docs.microsoft.com`.

Errors, warnings, and suggestions map to failure, warning, and notice annotations on **added PR-head lines**, in batches of at most 50 per request. Diagnostics without supported line locations, missing patches, unchanged lines, or files beyond GitHub's 3000-file API limit remain visible in a bounded summary (at most 50 entries and approximately 50 KiB), with the check's Details link pointing to the full report. Table options accept `collapsible_after` from 0 to 1000 and `max_row_count` from 1 to 1000.

PR updates replace only the existing generated preview section, preserving user content outside it (apart from migrating the legacy trailing build-report link). Ambiguous section markers fail explicitly. GitHub does not provide an atomic compare-and-swap for PR body edits or head/status changes, so independent human edits and changes in the final API-write interval cannot be made atomic with these checks.

## Deprecated artifact interfaces

The existing `ops-build-reporter` producer and `ops-build-reporter/publish` publisher retain their `pull_request` and `workflow_run` interfaces for migration compatibility. **Do not adopt the artifact publisher for new privileged workflows.** Matching schema, run metadata, and PR association do not authenticate diagnostic content: contributors can change producer workflows and manufacture valid artifacts.

The producer writes `report.json` (version 1, repository, PR/head SHA, workflow run ID/attempt, URL, previews, diagnostics, display options) and inspection-only `preview.md`. Its `artifact_path` output identifies the upload directory; `output_directory` overrides the runner-temp default. `max_wait_time_minutes` accepts 1 to 60. The publisher still requires `repo_token`, `artifact_directory`, and `producer_workflow_file`; optional `annotate_file_warnings` defaults to false. A status ID is never used as a workflow run ID by the new interface.

Version-one artifacts retain their concrete file-path/positive-line schema for older publishers. If newly collected diagnostics lack those locations, the legacy producer fails explicitly instead of dropping them or emitting an incompatible artifact; use the direct publisher to present such diagnostics.

Legacy reusable workflows are frozen to the reviewed baseline `b329fba1089460e042eb2267fc56a64124864ef7` instead of mutable `main` references. This preserves existing behavior but does **not** retrofit the new security boundary or the updated status-checker into those frozen snapshots. Migrate to the new publisher and independently pin the updated required checker.

## Development

Run `npm run build`, `npm test`, and `npm run package` in this directory. The trusted-status selector is shared from `status-checker/src/trusted-status.ts`; reporter compilation includes that source without depending on installed status-checker packages. Tests are type-checked before Jest runs.

Packaging generates producer, legacy publisher, and direct status publisher bundles from TypeScript. Do not hand-edit `dist`. Node build validation regenerates bundles and fails if tracked distributables differ from their sources.
