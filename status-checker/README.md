# Status checker GitHub Action

This action checks for Open Publishing Build system build warnings.:rocket:

Whether or not there are build warnings, you'll see a status check for this action in your pull request. If it passes, it means it ran without error and there are not build warnings or errors. If it fails, it means there are build warnings or errors, or there's a bug in this action.

## Usage

Add a workflow in your repository. The only required input is the read-only GitHub token. Pin the action to the full reviewed release SHA; replace the placeholder below after publishing the implementation.

For example, the following YAML example calls this status-checker Action.

```yml
on: [pull_request]

permissions:
  statuses: read

jobs:
  status_checker_job:
    runs-on: ubuntu-latest
    name: Checks the OpenPublishing.Build status check for build warnings
    steps:
    - uses: dotnet/docs-actions/status-checker@REVIEWED_RELEASE_SHA
      with:
        repo_token: ${{ github.token }}
```

The action reads the `OpenPublishing.Build` status for the PR **head** commit, not the synthetic merge commit. It needs no write permissions and works with fork PRs. Build warnings, failures, and errors fail validation; suggestions alone do not.

Statuses are paginated and filtered by exact `expected_context` (default `OpenPublishing.Build`) and the shared `OPS_CREATOR_ID` constant (`113403604`, the `learn-build-service-prod[bot]` account across repositories). The creator identity is not configurable. The newest trusted status by numeric ID wins, regardless of API ordering; an older success cannot override a newer pending or failed build. Statuses from other creators never satisfy validation.

Keep the existing required workflow/job names when updating this action. For previews and diagnostic annotations, use the separate [direct OPS status publisher](../ops-build-reporter/README.md). Its neutral informational check does not replace required warnings validation.
