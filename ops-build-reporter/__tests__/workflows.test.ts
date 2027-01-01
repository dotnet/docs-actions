import { describe, expect, it } from "@jest/globals";
import { readFileSync } from "fs";
import { resolve } from "path";

const { load }: { load: (text: string) => unknown } = require("js-yaml");
const workflow = (name: string) =>
    load(
        readFileSync(
            resolve(__dirname, "..", "..", ".github", "workflows", name),
            "utf8",
        ),
    );

describe("reusable workflow contracts", () => {
    it("collects artifacts and validates independently using only read permissions", () => {
        expect(workflow("ops-build-report.yml")).toMatchObject({
            on: { workflow_call: expect.anything() },
            permissions: { statuses: "read" },
            jobs: {
                collect: {
                    steps: expect.arrayContaining([
                        expect.objectContaining({
                            uses: "dotnet/docs-actions/ops-build-reporter@b329fba1089460e042eb2267fc56a64124864ef7",
                        }),
                        expect.objectContaining({
                            with: expect.objectContaining({
                                name: "ops-build-report",
                                path: "${{ steps.report.outputs.artifact_path }}",
                                "if-no-files-found": "error",
                                overwrite: true,
                            }),
                        }),
                    ]),
                },
                validate: {
                    steps: expect.arrayContaining([
                        expect.objectContaining({
                            uses: "dotnet/docs-actions/status-checker@b329fba1089460e042eb2267fc56a64124864ef7",
                        }),
                    ]),
                },
            },
        });
        const producer = workflow("ops-build-report.yml");
        expect(producer).not.toHaveProperty("jobs.collect.needs");
        expect(producer).not.toHaveProperty("jobs.validate.needs");
        expect(producer).not.toHaveProperty("permissions.checks");
        expect(producer).not.toHaveProperty("permissions.pull-requests");
    });

    it("publishes failed validation results from the exact triggering run without checking out PR code", () => {
        const publisher = workflow("ops-build-publish.yml");
        expect(publisher).toMatchObject({
            permissions: {
                actions: "read",
                "pull-requests": "write",
                checks: "write",
            },
            jobs: {
                publish: {
                    if: expect.stringContaining(
                        "github.event.workflow_run.conclusion == 'failure'",
                    ),
                    concurrency: { "cancel-in-progress": false },
                    steps: [
                        expect.objectContaining({
                            with: { "egress-policy": "audit" },
                        }),
                        expect.objectContaining({
                            with: {
                                name: "ops-build-report",
                                path: "${{ runner.temp }}/ops-build-report-download",
                                "run-id": "${{ github.event.workflow_run.id }}",
                                "github-token": "${{ github.token }}",
                            },
                        }),
                        expect.objectContaining({
                            uses: "dotnet/docs-actions/ops-build-reporter/publish@b329fba1089460e042eb2267fc56a64124864ef7",
                            with: expect.objectContaining({
                                producer_workflow_file:
                                    "${{ inputs.producer_workflow_file }}",
                                annotate_file_warnings:
                                    "${{ inputs.annotate_file_warnings }}",
                            }),
                        }),
                    ],
                },
            },
        });
        expect(JSON.stringify(publisher)).not.toContain("actions/checkout");
        expect(JSON.stringify(publisher)).not.toContain("secrets: inherit");
    });

    it("runs generated producer, publisher and checker entrypoints under Node 24", () => {
        for (const [file, entrypoint] of [
            ["action.yml", "dist/index.js"],
            ["publish/action.yml", "../dist/publish/index.js"],
            ["status/action.yml", "../dist/status/index.js"],
            ["../status-checker/action.yml", "dist/index.js"],
        ]) {
            const metadata = load(
                readFileSync(
                    resolve(__dirname, "..", ...file.split("/")),
                    "utf8",
                ),
            );
            expect(metadata).toHaveProperty("runs", {
                using: "node24",
                main: entrypoint,
            });
        }
    });

    it("serializes direct status publication and loads only immutable reviewed implementation code", () => {
        const publisher = workflow("ops-build-status-publish.yml");
        expect(publisher).toMatchObject({
            on: {
                workflow_call: {
                    inputs: {
                        implementation_sha: { required: true, type: "string" },
                    },
                },
            },
            permissions: {
                contents: "read",
                statuses: "read",
                "pull-requests": "write",
                checks: "write",
            },
            jobs: {
                publish: {
                    if: expect.stringContaining(
                        "github.event_name == 'status'",
                    ),
                    concurrency: {
                        group: "ops-status-publish-${{ github.repository }}",
                        "cancel-in-progress": false,
                    },
                    steps: expect.arrayContaining([
                        expect.objectContaining({
                            env: {
                                IMPLEMENTATION_SHA:
                                    "${{ inputs.implementation_sha }}",
                            },
                            run: expect.stringContaining("^[a-f0-9]{40}$"),
                        }),
                        expect.objectContaining({
                            uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
                            with: {
                                repository: "dotnet/docs-actions",
                                ref: "${{ inputs.implementation_sha }}",
                                path: ".ops-actions",
                                "persist-credentials": false,
                            },
                        }),
                        expect.objectContaining({
                            uses: "./.ops-actions/ops-build-reporter/status",
                        }),
                    ]),
                },
            },
        });
        const serialized = JSON.stringify(publisher);
        for (const forbidden of [
            "download-artifact",
            "workflow_run",
            "artifact_directory",
            "producer_workflow_file",
            "actions:read",
            "@main",
            "secrets: inherit",
        ]) {
            expect(serialized).not.toContain(forbidden);
        }
        for (const name of ["ops-build-report.yml", "ops-build-publish.yml"]) {
            expect(JSON.stringify(workflow(name))).not.toContain("@main");
        }
    });
});
