import { describe, expect, it } from "@jest/globals";
import { parseBuildReport } from "../src/report-parser";
import { validatePublicationReport } from "../src/report";

const sha = "a".repeat(40);
const empty =
    "<table><tr><td>File</td><td>Status</td><td>Details</td></tr></table>";
const metadata = (commit = sha, repository = "contributor/docs") => `<table>
    <tr><td>Git Repository (Branch)</td><td><a href="https://github.com/${repository}/tree/feature">docs(feature)</a></td></tr>
    <tr><td>Git Commit</td><td><a href="https://github.com/${repository}/commit/${commit}">${commit}</a></td></tr></table>`;

describe("OPS HTML parsing", () => {
    it("reads the complete severity table, including its first row after an omitted header end tag", () => {
        const report = parseBuildReport(
            metadata() +
                empty +
                `<TABLE><TBODY>
            <TR><TD>Severity</TD><TD>Type</TD><TD>File</TD><TD>Message</TD><TD>Source</TD><TD>Line, Column</TD>
            <TR><TD>Suggestion</TD><TD>User</TD><TD>docs/a.md</TD><TD>Use &#39;relative&#39; &amp;lt;links&amp;gt;.</TD><TD></TD><TD>13, 1</TD></TR>
            <TR><TD>Error</TD><TD>User</TD><TD>docs/b.md</TD><TD>Fix error.</TD><TD></TD><TD>2, 8</TD></TR>
            <TR><TD>Warning</TD><TD>User</TD><TD>docs/c.md</TD><TD>Fix warning.</TD><TD></TD><TD>0, 0</TD></TR>
            <TR><TD>Error</TD><TD>System</TD><TD></TD><TD>Repository-wide diagnostic.</TD><TD></TD><TD>N/A</TD></TR>
            </TBODY></TABLE>`,
        );
        expect(report.identity).toEqual({
            headSha: sha,
            sourceRepository: "contributor/docs",
        });
        expect(report.diagnostics).toEqual([
            {
                path: "docs/a.md",
                line: 13,
                severity: "Suggestion",
                message: "Use 'relative' &lt;links&gt;.",
            },
            {
                path: "docs/b.md",
                line: 2,
                severity: "Error",
                message: "Fix error.",
            },
            {
                path: "docs/c.md",
                line: null,
                severity: "Warning",
                message: "Fix warning.",
            },
            {
                path: null,
                line: null,
                severity: "Error",
                message: "Repository-wide diagnostic.",
            },
        ]);
        expect(
            validatePublicationReport({
                version: 1,
                repository: "dotnet/docs",
                pullNumber: 7,
                headSha: sha,
                buildReportUrl: "https://buildapi.docs.microsoft.com/report",
                previewLinks: [],
                diagnostics: report.diagnostics,
                collapsibleAfter: 12,
                maxRowCount: 50,
            }).diagnostics,
        ).toHaveLength(4);
    });
    it("prefers the complete severity table over duplicate file-detail summaries", () => {
        const overview = `<table><tr><td>File</td><td>Status</td><td>Details</td></tr>
            <tr><td>docs/a.md</td><td>Warning</td><td>Line 2: [Warning] Short summary.</td></tr></table>`;
        const detailed = `<table><tr><td>Severity</td><td>File</td><td>Message</td><td>Line, Column</td></tr>
            <tr><td>Warning</td><td>docs/a.md</td><td>Complete diagnostic.</td><td>2, 1</td></tr></table>`;
        expect(parseBuildReport(overview + detailed).diagnostics).toEqual([
            {
                path: "docs/a.md",
                line: 2,
                severity: "Warning",
                message: "Complete diagnostic.",
            },
        ]);
    });
    it("recognizes an explicitly empty severity table", () => {
        expect(
            parseBuildReport(
                "<table><tr><td>Severity</td><td>File</td><td>Message</td></tr></table>",
            ).diagnostics,
        ).toEqual([]);
    });
    it("does not claim a clean report when summary counts contradict an empty diagnostic table", () => {
        const detailed =
            "<table><tr><td>Severity</td><td>File</td><td>Message</td></tr></table>";
        const counts =
            "<table><tr><td>File Name</td><td>Error</td><td>Warning</td><td>Suggestion</td></tr><tr><td>a.md</td><td>0</td><td>1</td><td>0</td></tr></table>";
        expect(() => parseBuildReport(empty + detailed + counts)).toThrow(
            "declares diagnostics",
        );
        expect(() =>
            parseBuildReport(
                empty +
                    detailed +
                    counts.replace("<td>1</td>", "<td>unknown</td>"),
            ),
        ).toThrow("Malformed OPS diagnostic counts");
    });
    it.each([
        "<table><tr><td>Changed severity heading</td><td>File</td><td>Message</td><td>Line, Column</td></tr></table>",
        "<table><tr><td>Severity</td><td>File</td><td>Changed heading</td></tr></table>",
        "<table><tr><td>Severity</td><td>File</td><td>Message</td></tr><tr><td>Info</td><td>a.md</td><td>Changed severity</td></tr></table>",
        "<table><tr><td>Severity</td><td>File</td><td>Message</td></tr><tr><td>Error</td><td>a.md</td></tr></table>",
    ])(
        "does not mistake a malformed detailed table for clean file results",
        (html) => {
            expect(() => parseBuildReport(empty + html)).toThrow();
        },
    );
    it("reads previews by header index and decodes entities exactly once", () => {
        const report = parseBuildReport(
            empty +
                `<table>
            <tr><th>Preview URL</th><th>Status</th><th>File</th></tr>
            <tr><td><a href="https://review.learn.microsoft.com/a?x=1&amp;y=2">View</a></td><td>Succeeded</td><td>docs/a&#38;b.md</td></tr></table>`,
        );
        expect([...report.previewLinks]).toEqual([
            ["docs/a&b.md", "https://review.learn.microsoft.com/a?x=1&y=2"],
        ]);
    });
    it.each([
        metadata("not-sha"),
        metadata().replace(`/commit/${sha}`, `/commit/${"b".repeat(40)}`),
        metadata().replace(
            "https://github.com/contributor/docs/tree",
            "https://github.com/other/docs/tree",
        ),
        metadata().replace(
            "https://github.com/contributor/docs/commit",
            "https://evil.example/contributor/docs/commit",
        ),
        metadata() + metadata(),
        "<table><tr><td>Git Repository (Branch)</td><td>unknown</td></tr></table>",
    ])("rejects malformed or contradictory source metadata", (html) => {
        expect(() => parseBuildReport(html + empty)).toThrow();
    });
});
