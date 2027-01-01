import { getInput, info, warning } from "@actions/core";
import { context, getOctokit } from "@actions/github";
import {
    latestTrustedStatus,
    OPS_CREATOR_ID,
    OpsStatus,
} from "../../status-checker/src/trusted-status";
import { downloadUrl } from "./download";
import { annotateChangedLines } from "./pull-updater";
import { parseBuildReport } from "./report-parser";
import {
    mergeReportIntoBody,
    validatePublicationReport,
    validateUrl,
} from "./report";
import { workflowInput } from "./types/WorkflowInput";

type StatusEvent = {
    id: number;
    sha: string;
    context: string;
    state: string;
    target_url: string;
    repository: { id: number; full_name: string };
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateStatusEvent(
    value: unknown,
    repository: string,
    expectedContext: string,
): StatusEvent {
    if (
        !isRecord(value) ||
        !isRecord(value.repository) ||
        typeof value.repository.full_name !== "string" ||
        value.repository.full_name.toLowerCase() !== repository.toLowerCase() ||
        typeof value.repository.id !== "number" ||
        !Number.isSafeInteger(value.repository.id) ||
        value.repository.id <= 0 ||
        typeof value.id !== "number" ||
        !Number.isSafeInteger(value.id) ||
        value.id <= 0 ||
        typeof value.sha !== "string" ||
        !/^[a-f0-9]{40}$/.test(value.sha) ||
        value.context !== expectedContext ||
        typeof value.state !== "string" ||
        !["success", "failure", "error"].includes(value.state) ||
        typeof value.target_url !== "string"
    ) {
        throw new Error("Invalid OPS status event identity or terminal state.");
    }
    return {
        id: value.id,
        sha: value.sha,
        context: expectedContext,
        state: value.state,
        target_url: validateUrl(value.target_url, "report"),
        repository: {
            id: value.repository.id,
            full_name: value.repository.full_name,
        },
    };
}

export function authorizeStatus(
    event: StatusEvent,
    statuses: OpsStatus[],
): boolean {
    const exact = statuses.find((status) => status.id === event.id);
    if (
        !exact ||
        exact.context !== event.context ||
        exact.state !== event.state ||
        exact.target_url !== event.target_url ||
        !exact.creator ||
        exact.creator.id !== OPS_CREATOR_ID
    ) {
        throw new Error(
            "OPS event does not match an API-verified trusted status.",
        );
    }
    return latestTrustedStatus(statuses, event.context)?.id === event.id;
}

class SupersededPublication extends Error {}

function booleanInput(name: string): boolean {
    const value = getInput(name).toLowerCase();
    if (!["", "true", "false"].includes(value)) {
        throw new Error(`${name} must be true or false.`);
    }
    return value === "true";
}

export async function publishStatusReport(token: string): Promise<void> {
    if (context.eventName !== "status") {
        throw new Error("The direct OPS publisher requires a status event.");
    }
    const expectedContext =
        getInput("expected_context") || "OpenPublishing.Build";
    const annotate = booleanInput("annotate_file_warnings");
    const dryRun = booleanInput("dry_run");
    const { owner, repo } = context.repo;
    const repository = `${owner}/${repo}`;
    const event = validateStatusEvent(
        context.payload,
        repository,
        expectedContext,
    );
    const octokit = getOctokit(token);
    const { data: base } = await octokit.rest.repos.get({ owner, repo });
    if (
        base.id !== event.repository.id ||
        base.full_name.toLowerCase() !== repository.toLowerCase()
    ) {
        throw new Error(
            "Status event repository does not match the GitHub API.",
        );
    }
    const isCurrentStatus = async () =>
        authorizeStatus(
            event,
            await octokit.paginate(
                octokit.rest.repos.listCommitStatusesForRef,
                { owner, repo, ref: event.sha, per_page: 100 },
            ),
        );
    if (!(await isCurrentStatus())) {
        warning("Skipping superseded OPS status event.");
        return;
    }

    const associated = await octokit.paginate(
        octokit.rest.repos.listPullRequestsAssociatedWithCommit,
        {
            owner,
            repo,
            commit_sha: event.sha,
            per_page: 100,
        },
    );
    // Fork associations can be absent or incomplete. Enumerate all open PRs as well.
    const open = await octokit.paginate(octokit.rest.pulls.list, {
        owner,
        repo,
        state: "open",
        per_page: 100,
    });
    const eligible = [
        ...new Set(
            [...associated, ...open]
                .filter(
                    (pull) =>
                        pull.state === "open" &&
                        pull.head.sha === event.sha &&
                        pull.base.repo.full_name.toLowerCase() ===
                            repository.toLowerCase(),
                )
                .map((pull) => pull.number),
        ),
    ];
    if (!eligible.length) {
        info("No open PR currently has the OPS-tested head SHA.");
        return;
    }
    const html = await downloadUrl(event.target_url);
    const parsed = parseBuildReport(html);
    if (parsed.identity && parsed.identity.headSha !== event.sha) {
        throw new Error(
            "OPS report commit does not match the verified status SHA.",
        );
    }
    const diagnostics = parsed.diagnostics;
    const previewLinks = [...parsed.previewLinks].map(([path, url]) => ({
        path,
        url,
    }));

    for (const pullNumber of eligible) {
        const report = validatePublicationReport({
            version: 1,
            repository,
            pullNumber,
            headSha: event.sha,
            buildReportUrl: event.target_url,
            previewLinks,
            diagnostics,
            collapsibleAfter: workflowInput.collapsibleAfter,
            maxRowCount: workflowInput.maxRowCount,
        });
        const currentPull = async () => {
            if (!(await isCurrentStatus()))
                throw new SupersededPublication(
                    "A newer trusted OPS status exists.",
                );
            const { data: pull } = await octokit.rest.pulls.get({
                owner,
                repo,
                pull_number: pullNumber,
            });
            if (
                pull.number !== pullNumber ||
                pull.state !== "open" ||
                pull.head.sha !== event.sha ||
                pull.base.repo.full_name.toLowerCase() !==
                    repository.toLowerCase()
            ) {
                throw new SupersededPublication(
                    "The PR is closed, belongs to another base, or has a newer head.",
                );
            }
            if (
                parsed.identity?.sourceRepository &&
                pull.head.repo?.full_name.toLowerCase() !==
                    parsed.identity.sourceRepository.toLowerCase()
            ) {
                throw new Error(
                    "OPS report source repository does not match the verified PR head.",
                );
            }
            return pull;
        };
        try {
            const pull = await currentPull();
            const body = mergeReportIntoBody(pull.body ?? "", report);
            if (body.length > 65536)
                throw new Error(
                    "Updated PR description exceeds GitHub's 65536-character limit.",
                );
            if (dryRun) {
                info(
                    `Dry run verified PR ${pullNumber}, OPS status ${event.id}: ${report.previewLinks.length} previews, ${report.diagnostics.length} diagnostics; no writes.`,
                );
                continue;
            }
            if (body !== (pull.body ?? "")) {
                await octokit.rest.pulls.update({
                    owner,
                    repo,
                    pull_number: pullNumber,
                    body,
                });
            }
            if (annotate) {
                await annotateChangedLines(
                    token,
                    pullNumber,
                    event.sha,
                    report.diagnostics,
                    report.buildReportUrl,
                    `ops-status:${pullNumber}:${event.id}`,
                    async () => {
                        await currentPull();
                    },
                );
            }
            info(`Published OPS status ${event.id} for PR ${pullNumber}.`);
        } catch (error: unknown) {
            if (!(error instanceof SupersededPublication)) throw error;
            warning(
                `Stopped stale OPS publication for PR ${pullNumber}: ${error.message}`,
            );
        }
    }
}
