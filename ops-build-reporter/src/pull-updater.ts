import { info, setOutput } from "@actions/core";
import { context, getOctokit } from "@actions/github";
import { downloadUrl } from "./download";
import {
    extractDiagnosticsFromBuildReport,
    extractPreviewLinksFromBuildReport,
    parseBuildReport,
} from "./report-parser";
export {
    extractDiagnosticsFromBuildReport,
    extractPreviewLinksFromBuildReport,
} from "./report-parser";
import { mkdir, writeFile } from "fs/promises";
import { join } from "path";
import {
    BuildDiagnostic,
    LocatedBuildDiagnostic,
    MAX_REPORT_BYTES,
    PREVIEW_TABLE_START,
    PREVIEW_TABLE_END,
    mergeReportIntoBody,
    renderPreviewTable,
    validateReport,
    validateUrl,
    escapeText,
} from "./report";
import { workflowInput } from "./types/WorkflowInput";
import { latestTrustedStatus } from "../../status-checker/src/trusted-status";

const OPS_CHECK_NAME = "OpenPublishing.Build";
const OPS_POLL_DELAY_MS = 30_000;

type StatusCheck = {
    name: string;
    status: string;
    detailsUrl: string | null;
};

export async function createBuildReport(token: string): Promise<void> {
    if (context.eventName !== "pull_request") {
        throw new Error("The artifact producer requires a pull_request event.");
    }
    const commitOid = context.payload.pull_request?.head.sha;
    const pullNumber = context.payload.pull_request?.number;
    if (!commitOid || !pullNumber) {
        throw new Error("Unable to resolve PR number and head commit SHA.");
    }

    const opsCheck = await waitForStatusCheck(
        token,
        commitOid,
        OPS_CHECK_NAME,
        calculateMaxPollAttempts(
            workflowInput.maxWaitTimeMinutes,
            OPS_POLL_DELAY_MS,
        ),
        OPS_POLL_DELAY_MS,
    );

    if (!opsCheck || !opsCheck.detailsUrl) {
        throw new Error(
            `Unable to find a completed ${OPS_CHECK_NAME} status with a report URL.`,
        );
    }

    validateUrl(opsCheck.detailsUrl, "report");
    const buildReportHtml = await downloadUrl(opsCheck.detailsUrl);
    if (!buildReportHtml) {
        throw new Error("OPS build report HTML was empty.");
    }

    const parsed = parseBuildReport(buildReportHtml);
    const previewLinks = parsed.previewLinks;
    const report = validateReport({
        version: 1,
        repository: `${context.repo.owner}/${context.repo.repo}`,
        pullNumber,
        headSha: commitOid,
        runId: context.runId,
        runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
        buildReportUrl: opsCheck.detailsUrl,
        previewLinks: [...previewLinks].map(([path, url]) => ({ path, url })),
        diagnostics: parsed.diagnostics,
        collapsibleAfter: workflowInput.collapsibleAfter,
        maxRowCount: workflowInput.maxRowCount,
    });
    const json = JSON.stringify(report);
    if (Buffer.byteLength(json) > MAX_REPORT_BYTES) {
        throw new Error("OPS report exceeds the 10 MiB artifact limit.");
    }
    await mkdir(workflowInput.outputDirectory, { recursive: true });
    await writeFile(
        join(workflowInput.outputDirectory, "report.json"),
        json,
        "utf8",
    );
    await writeFile(
        join(workflowInput.outputDirectory, "preview.md"),
        mergeReportIntoBody("", report).trim(),
        "utf8",
    );
    setOutput("artifact_path", workflowInput.outputDirectory);
    info(
        `Prepared ${report.previewLinks.length} previews and ${report.diagnostics.length} diagnostics.`,
    );
}

async function waitForStatusCheck(
    token: string,
    commitSha: string,
    checkName: string,
    maxAttempts: number,
    pollDelayMs: number,
): Promise<StatusCheck | null> {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const check = await getSpecificStatusCheck(token, commitSha, checkName);
        if (check) {
            info(
                `Found ${checkName} status check (${check.status}) on attempt ${attempt}/${maxAttempts}.`,
            );

            if (check.status === "success") {
                return check;
            }

            if (check.status === "failure" || check.status === "error") {
                return check;
            }
        } else {
            info(
                `${checkName} status check not found on attempt ${attempt}/${maxAttempts}.`,
            );
        }

        if (attempt < maxAttempts) {
            await delay(pollDelayMs);
        }
    }

    return null;
}

async function getSpecificStatusCheck(
    token: string,
    commitSha: string,
    checkName: string,
): Promise<StatusCheck | null> {
    const octokit = getOctokit(token);
    const statuses = await octokit.paginate(
        octokit.rest.repos.listCommitStatusesForRef,
        {
            owner: context.repo.owner,
            repo: context.repo.repo,
            ref: commitSha,
            per_page: 100,
        },
    );

    const exactMatch = latestTrustedStatus(statuses, checkName);

    if (!exactMatch) {
        return null;
    }

    return {
        name: exactMatch.context,
        status: exactMatch.state,
        detailsUrl: exactMatch.target_url,
    };
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function calculateMaxPollAttempts(
    maxWaitTimeMinutes: number,
    pollDelayMs: number,
): number {
    return pollDelayMs > 0
        ? Math.max(
              1,
              Math.floor((maxWaitTimeMinutes * 60_000) / pollDelayMs) + 1,
          )
        : 1;
}

function extractChangedLinesFromPatch(patch: string): Set<number> {
    const changedLines = new Set<number>();
    let newLine = 0;

    for (const patchLine of patch.split("\n")) {
        const hunk = patchLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (hunk) {
            newLine = Number(hunk[1]);
            continue;
        }

        if (newLine === 0) {
            continue;
        }
        if (patchLine.startsWith("+")) {
            changedLines.add(newLine);
            newLine++;
        } else if (
            !patchLine.startsWith("-") &&
            !patchLine.startsWith("\\ No newline") &&
            newLine > 0
        ) {
            newLine++;
        }
    }

    return changedLines;
}

function filterDiagnosticsToChangedLines(
    diagnostics: BuildDiagnostic[],
    changedLinesByPath: Map<string, Set<number>>,
): LocatedBuildDiagnostic[] {
    return diagnostics.filter(
        (diagnostic): diagnostic is LocatedBuildDiagnostic =>
            diagnostic.path !== null &&
            diagnostic.line !== null &&
            !!changedLinesByPath.get(diagnostic.path)?.has(diagnostic.line),
    );
}

export async function annotateChangedLines(
    token: string,
    pullNumber: number,
    commitOid: string,
    diagnostics: BuildDiagnostic[],
    buildReportUrl: string,
    externalId: string,
    beforeWrite: () => Promise<void> = async () => {},
): Promise<void> {
    const octokit = getOctokit(token);
    const files = await octokit.paginate(octokit.rest.pulls.listFiles, {
        owner: context.repo.owner,
        repo: context.repo.repo,
        pull_number: pullNumber,
        per_page: 100,
    });
    const changedLinesByPath = new Map<string, Set<number>>();
    for (const file of files) {
        if (file.patch) {
            changedLinesByPath.set(
                file.filename,
                extractChangedLinesFromPatch(file.patch),
            );
        }
    }

    const filteredDiagnostics = filterDiagnosticsToChangedLines(
        diagnostics,
        changedLinesByPath,
    );
    const annotations = filteredDiagnostics.map((diagnostic) => ({
        path: diagnostic.path,
        start_line: diagnostic.line,
        end_line: diagnostic.line,
        annotation_level: (diagnostic.severity === "Error"
            ? "failure"
            : diagnostic.severity === "Warning"
              ? "warning"
              : "notice") as "failure" | "warning" | "notice",
        title: `OPS ${diagnostic.severity}`,
        message: diagnostic.message,
    }));
    const ANNOTATION_BATCH_SIZE = 50;
    const inline = new Set<BuildDiagnostic>(filteredDiagnostics);
    const unmapped = diagnostics.filter(
        (diagnostic) => !inline.has(diagnostic),
    );
    let summary = `${annotations.length} error(s), warning(s), or suggestion(s) found on changed lines.\n\n`;
    summary += `${unmapped.length} diagnostic(s) could not be annotated inline (unchanged lines, missing patches, unsupported locations, or GitHub's 3000-file limit).\n\n`;
    let shown = 0;
    for (const diagnostic of unmapped.slice(0, 50)) {
        const row = `- **${diagnostic.severity}** ${escapeText(diagnostic.path ?? "(repository-wide)")}${diagnostic.line === null ? "" : `:${diagnostic.line}`}: ${escapeText(diagnostic.message)}\n`;
        if (Buffer.byteLength(summary + row) > 50_000) break;
        summary += row;
        shown++;
    }
    summary += `\nShowing ${shown} of ${unmapped.length} non-inline diagnostics. See the full report using the check's Details link.`;
    const firstBatch = annotations.slice(0, ANNOTATION_BATCH_SIZE);
    const existing = await octokit.paginate(octokit.rest.checks.listForRef, {
        owner: context.repo.owner,
        repo: context.repo.repo,
        ref: commitOid,
        check_name: "OpenPublishing.Build annotations",
        per_page: 100,
    });
    if (
        existing.some(
            (check) =>
                check.external_id === externalId &&
                check.status === "completed" &&
                check.conclusion === "neutral",
        )
    ) {
        info("Annotations for this run attempt have already been published.");
        return;
    }
    for (const check of existing.filter(
        (check) =>
            check.external_id === externalId && check.status !== "completed",
    )) {
        await beforeWrite();
        await octokit.rest.checks.update({
            owner: context.repo.owner,
            repo: context.repo.repo,
            check_run_id: check.id,
            status: "completed",
            conclusion: "cancelled",
        });
    }
    await beforeWrite();
    const response = await octokit.rest.checks.create({
        owner: context.repo.owner,
        repo: context.repo.repo,
        name: "OpenPublishing.Build annotations",
        head_sha: commitOid,
        external_id: externalId,
        status: "in_progress",
        details_url: buildReportUrl,
        output: {
            title: "OpenPublishing.Build diagnostics",
            summary,
            annotations: firstBatch,
        },
    });

    for (
        let index = ANNOTATION_BATCH_SIZE;
        index < annotations.length;
        index += ANNOTATION_BATCH_SIZE
    ) {
        await beforeWrite();
        await octokit.rest.checks.update({
            owner: context.repo.owner,
            repo: context.repo.repo,
            check_run_id: response.data.id,
            output: {
                title: "OpenPublishing.Build diagnostics",
                summary,
                annotations: annotations.slice(
                    index,
                    index + ANNOTATION_BATCH_SIZE,
                ),
            },
        });
    }

    await beforeWrite();
    await octokit.rest.checks.update({
        owner: context.repo.owner,
        repo: context.repo.repo,
        check_run_id: response.data.id,
        status: "completed",
        conclusion: "neutral",
    });
    info(`Annotated ${annotations.length} changed line(s).`);
}

function buildMarkdownPreviewTableFromExtractedLinks(
    previewLinks: Map<string, string>,
    commitOid: string,
    checksUrl: string,
): string {
    return renderPreviewTable(
        previewLinks,
        `${context.repo.owner}/${context.repo.repo}`,
        commitOid,
        checksUrl,
        workflowInput.collapsibleAfter,
        workflowInput.maxRowCount,
    );
}

function replaceExistingTable(body: string, table: string) {
    const startIndex = body.indexOf(PREVIEW_TABLE_START);
    if (startIndex === -1) {
        return "Unable to parse starting index of existing markdown table.";
    }
    const endIndex = body.lastIndexOf(PREVIEW_TABLE_END);
    if (endIndex === -1) {
        return "Unable to parse ending index of existing markdown table.";
    }
    const start = body.substring(0, startIndex + PREVIEW_TABLE_START.length);
    const tail = body.substring(endIndex);

    return `${start}\n\n---\n\n${table}\n\n${tail}`;
}

function appendTable(body: string, table: string) {
    return `${body}\n\n${PREVIEW_TABLE_START}\n\n---\n\n${table}\n${PREVIEW_TABLE_END}`;
}

export const exportedForTesting = {
    appendTable,
    buildMarkdownPreviewTableFromExtractedLinks,
    calculateMaxPollAttempts,
    extractChangedLinesFromPatch,
    extractDiagnosticsFromBuildReport,
    extractPreviewLinksFromBuildReport,
    filterDiagnosticsToChangedLines,
    PREVIEW_TABLE_END,
    PREVIEW_TABLE_START,
    replaceExistingTable,
};
