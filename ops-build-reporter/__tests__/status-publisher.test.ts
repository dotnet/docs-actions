import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { context } from "@actions/github";
import {
    publishStatusReport,
    validateStatusEvent,
    authorizeStatus,
} from "../src/status-publisher";
import { downloadUrl } from "../src/download";
import { OpsStatus } from "../../status-checker/src/trusted-status";

jest.mock(
    "@actions/core",
    () => ({
        info: jest.fn(),
        warning: jest.fn(),
        getInput: (name: string) => inputs[name] ?? "",
    }),
    { virtual: true },
);
jest.mock(
    "@actions/github",
    () => ({
        context: {
            repo: { owner: "dotnet", repo: "docs" },
            eventName: "status",
            payload: {},
        },
        getOctokit: () => octokit,
    }),
    { virtual: true },
);
jest.mock("../src/download", () => ({ downloadUrl: jest.fn() }));

const sha = "a".repeat(40);
const url = "https://buildapi.docs.microsoft.com/Output/BuildReport";
const eventFixture = () => ({
    id: 100,
    sha,
    context: "OpenPublishing.Build",
    state: "success",
    target_url: url,
    repository: { id: 1, full_name: "dotnet/docs" },
});
const statusFixture = (): OpsStatus => ({
    id: 100,
    context: "OpenPublishing.Build",
    state: "success",
    target_url: url,
    creator: { id: 113403604 },
});
const pullFixture = (number = 7) => ({
    number,
    state: "open",
    body: "User text.",
    head: { sha, repo: { full_name: "contributor/docs" } },
    base: { repo: { full_name: "dotnet/docs" } },
});
const html = `<table><tr><td>File</td><td>Status</td><td>Preview URL</td><td>Details</td></tr>
<tr><td>docs/a.md</td><td>Warning</td><td></td><td>Line 2: [Warning] Fix &lt;script&gt; text.</td></tr></table>`;
const listStatuses = jest.fn();
const associations = jest.fn();
const listPulls = jest.fn();
const listFiles = jest.fn();
const listChecks = jest.fn();
const getRepo =
    jest.fn<
        (
            ...args: unknown[]
        ) => Promise<{ data: { id: number; full_name: string } }>
    >();
const getPull =
    jest.fn<
        (
            ...args: unknown[]
        ) => Promise<{ data: ReturnType<typeof pullFixture> }>
    >();
const updatePull = jest.fn<(...args: unknown[]) => Promise<void>>();
const createCheck =
    jest.fn<(...args: unknown[]) => Promise<{ data: { id: number } }>>();
const updateCheck = jest.fn<(...args: unknown[]) => Promise<void>>();
const paginate =
    jest.fn<(route: unknown, params: unknown) => Promise<unknown[]>>();
const octokit = {
    rest: {
        repos: {
            get: getRepo,
            listCommitStatusesForRef: listStatuses,
            listPullRequestsAssociatedWithCommit: associations,
        },
        pulls: { get: getPull, update: updatePull, list: listPulls, listFiles },
        checks: {
            listForRef: listChecks,
            create: createCheck,
            update: updateCheck,
        },
    },
    paginate,
};
let inputs: Record<string, string>;
let statuses: OpsStatus[];
let pulls: ReturnType<typeof pullFixture>[];
let associated: ReturnType<typeof pullFixture>[];
let checks: { external_id: string; status: string; conclusion: string }[];

beforeEach(() => {
    context.eventName = "status";
    context.payload = {
        ...eventFixture(),
        repository: {
            ...eventFixture().repository,
            name: "docs",
            owner: { login: "dotnet", name: "dotnet" },
        },
    };
    inputs = {
        annotate_file_warnings: "true",
    };
    statuses = [statusFixture()];
    pulls = [pullFixture()];
    associated = [];
    checks = [];
    getRepo.mockResolvedValue({ data: { id: 1, full_name: "dotnet/docs" } });
    getPull.mockImplementation(async (...args) => {
        const number = (args[0] as { pull_number: number }).pull_number;
        const pull = pulls.find((pull) => pull.number === number);
        if (!pull) throw new Error("PR not found");
        return { data: structuredClone(pull) };
    });
    updatePull.mockImplementation(async (...args) => {
        const { pull_number, body } = args[0] as {
            pull_number: number;
            body: string;
        };
        pulls.find((pull) => pull.number === pull_number)!.body = body;
    });
    createCheck.mockResolvedValue({ data: { id: 99 } });
    updateCheck.mockResolvedValue(undefined);
    jest.mocked(downloadUrl).mockResolvedValue(html);
    paginate.mockImplementation(async (route) => {
        if (route === listStatuses) return structuredClone(statuses);
        if (route === associations) return associated;
        if (route === listPulls) return structuredClone(pulls);
        if (route === listChecks) return checks;
        if (route === listFiles)
            return [
                {
                    filename: "docs/a.md",
                    patch: "@@ -1 +1,2 @@\n same\n+added",
                },
            ];
        throw new Error("Unexpected route");
    });
});

describe("status authorization", () => {
    it.each([
        { id: 0 },
        { id: "100" },
        { sha: "not-sha" },
        { context: "other" },
        { state: "pending" },
        { state: "unknown" },
        { repository: { id: 2, full_name: "other/docs" } },
        { target_url: "https://evil.example/report" },
    ])("rejects malformed or mismatched events: %j", (change) => {
        expect(() =>
            validateStatusEvent(
                { ...eventFixture(), ...change },
                "dotnet/docs",
                "OpenPublishing.Build",
            ),
        ).toThrow();
    });
    it.each([
        { id: 101 },
        { context: "other" },
        { state: "failure" },
        { target_url: `${url}/different` },
        { creator: null },
        { creator: { id: 999 } },
    ])(
        "requires the exact event status and trusted creator in the API: %j",
        (change) => {
            expect(() =>
                authorizeStatus(eventFixture(), [
                    { ...statusFixture(), ...change },
                ]),
            ).toThrow("API-verified");
        },
    );
    it.each(["pending", "failure", "error", "success"])(
        "rejects an older success when a newer trusted %s exists",
        (state) => {
            expect(
                authorizeStatus(eventFixture(), [
                    statusFixture(),
                    { ...statusFixture(), id: 101, state },
                ]),
            ).toBe(false);
        },
    );
});

describe("direct OPS publication", () => {
    it("resolves empty fork associations through paginated open PRs and targets the event SHA", async () => {
        await publishStatusReport("token");
        expect(paginate).toHaveBeenCalledWith(listPulls, {
            owner: "dotnet",
            repo: "docs",
            state: "open",
            per_page: 100,
        });
        expect(paginate).toHaveBeenCalledWith(listStatuses, {
            owner: "dotnet",
            repo: "docs",
            ref: sha,
            per_page: 100,
        });
        expect(downloadUrl).toHaveBeenCalledWith(url);
        expect(updatePull).toHaveBeenCalledWith(
            expect.objectContaining({
                pull_number: 7,
                body: expect.stringContaining("User text."),
            }),
        );
        expect(createCheck).toHaveBeenCalledWith(
            expect.objectContaining({
                head_sha: sha,
                external_id: "ops-status:7:100",
                output: expect.objectContaining({
                    annotations: [
                        expect.objectContaining({
                            annotation_level: "warning",
                            message: "Fix <script> text.",
                        }),
                    ],
                }),
            }),
        );
        expect(updateCheck).toHaveBeenLastCalledWith(
            expect.objectContaining({ conclusion: "neutral" }),
        );
    });
    it("publishes separately to every matching PR, including incomplete commit associations", async () => {
        pulls.push(pullFixture(8));
        associated = [pullFixture()];
        await publishStatusReport("token");
        expect(updatePull).toHaveBeenCalledTimes(2);
        expect(createCheck).toHaveBeenCalledWith(
            expect.objectContaining({ external_id: "ops-status:8:100" }),
        );
    });
    it("does not fetch or publish for unrelated heads or base repositories", async () => {
        pulls[0].head.sha = "b".repeat(40);
        pulls.push({
            ...pullFixture(8),
            base: { repo: { full_name: "other/docs" } },
        });
        await publishStatusReport("token");
        expect(downloadUrl).not.toHaveBeenCalled();
        expect(updatePull).not.toHaveBeenCalled();
    });
    it("rejects a repository ID mismatch independently through the API", async () => {
        getRepo.mockResolvedValue({
            data: { id: 2, full_name: "dotnet/docs" },
        });
        await expect(publishStatusReport("token")).rejects.toThrow(
            "repository",
        );
        expect(downloadUrl).not.toHaveBeenCalled();
    });
    it.each(["pull_request", "workflow_run", "pull_request_target"])(
        "rejects %s events",
        async (event) => {
            context.eventName = event;
            await expect(publishStatusReport("token")).rejects.toThrow(
                "requires a status event",
            );
        },
    );
    it("skips an out-of-order status before report retrieval", async () => {
        statuses.push({ ...statusFixture(), id: 101, state: "pending" });
        await publishStatusReport("token");
        expect(downloadUrl).not.toHaveBeenCalled();
    });
    it.each(["head", "status", "closed"])(
        "rechecks %s after report retrieval before writing",
        async (change) => {
            jest.mocked(downloadUrl).mockImplementation(async () => {
                if (change === "head") pulls[0].head.sha = "b".repeat(40);
                if (change === "status")
                    statuses.push({
                        ...statusFixture(),
                        id: 101,
                        state: "pending",
                    });
                if (change === "closed") pulls[0].state = "closed";
                return html;
            });
            await publishStatusReport("token");
            expect(updatePull).not.toHaveBeenCalled();
            expect(createCheck).not.toHaveBeenCalled();
        },
    );
    it("stops annotation writes if a newer status arrives during publication", async () => {
        updatePull.mockImplementation(async () => {
            statuses.push({ ...statusFixture(), id: 101, state: "pending" });
        });
        await publishStatusReport("token");
        expect(updatePull).toHaveBeenCalledTimes(1);
        expect(createCheck).not.toHaveBeenCalled();
    });
    it("deduplicates delivered events by PR and status identity", async () => {
        await publishStatusReport("token");
        checks = [
            {
                external_id: "ops-status:7:100",
                status: "completed",
                conclusion: "neutral",
            },
        ];
        await publishStatusReport("token");
        expect(updatePull).toHaveBeenCalledTimes(1);
        expect(createCheck).toHaveBeenCalledTimes(1);
    });
    it("keeps body updates when annotations are disabled", async () => {
        inputs.annotate_file_warnings = "false";
        await publishStatusReport("token");
        expect(updatePull).toHaveBeenCalledTimes(1);
        expect(createCheck).not.toHaveBeenCalled();
    });
    it("supports a read-only canary without requesting any Checks API operations", async () => {
        inputs.dry_run = "true";
        await publishStatusReport("read-only-token");
        expect(downloadUrl).toHaveBeenCalledWith(url);
        expect(getPull).toHaveBeenCalled();
        expect(updatePull).not.toHaveBeenCalled();
        expect(createCheck).not.toHaveBeenCalled();
        expect(updateCheck).not.toHaveBeenCalled();
        expect(paginate).not.toHaveBeenCalledWith(
            listChecks,
            expect.anything(),
        );
    });
    it("fails explicitly for parser drift, download failures and API write failures", async () => {
        jest.mocked(downloadUrl).mockResolvedValueOnce(
            "<html>New layout</html>",
        );
        await expect(publishStatusReport("token")).rejects.toThrow(
            "Unrecognized OPS report layout",
        );
        expect(updatePull).not.toHaveBeenCalled();
        jest.mocked(downloadUrl).mockRejectedValueOnce(
            new Error("download failed"),
        );
        await expect(publishStatusReport("token")).rejects.toThrow(
            "download failed",
        );
        updatePull.mockRejectedValueOnce(new Error("forbidden"));
        await expect(publishStatusReport("token")).rejects.toThrow("forbidden");
    });
    it("validates source repository and commit metadata when OPS includes them", async () => {
        const metadata = (
            commit: string,
            repository = "contributor/docs",
        ) => `<table>
            <tr><td>Git Commit</td><td><a href="https://github.com/${repository}/commit/${commit}">${commit}</a></td></tr></table>`;
        jest.mocked(downloadUrl).mockResolvedValueOnce(
            metadata("b".repeat(40)) + html,
        );
        await expect(publishStatusReport("token")).rejects.toThrow(
            "report commit",
        );
        expect(updatePull).not.toHaveBeenCalled();
        jest.mocked(downloadUrl).mockResolvedValueOnce(
            metadata(sha, "other/docs") + html,
        );
        await expect(publishStatusReport("token")).rejects.toThrow(
            "source repository",
        );
        expect(updatePull).not.toHaveBeenCalled();
        jest.mocked(downloadUrl).mockResolvedValueOnce(metadata(sha) + html);
        await publishStatusReport("token");
        expect(updatePull).toHaveBeenCalledTimes(1);
    });
});
