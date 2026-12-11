import { parse, DefaultTreeAdapterMap } from "parse5";
import { BuildDiagnostic, MAX_REPORT_BYTES } from "./report";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
type Cell = { text: string; href?: string };
type Table = Cell[][];
export type ReportIdentity = { headSha: string; sourceRepository?: string };

function elements(node: Node, tagName: string): Element[] {
    const result: Element[] = [];
    const stack: Node[] =
        "childNodes" in node ? [...node.childNodes].reverse() : [];
    while (stack.length) {
        const current = stack.pop()!;
        if ("tagName" in current && current.tagName === tagName)
            result.push(current);
        if ("childNodes" in current) {
            for (let index = current.childNodes.length - 1; index >= 0; index--)
                stack.push(current.childNodes[index]);
        }
    }
    return result;
}

function text(node: Node): string {
    const parts: string[] = [];
    const stack: Node[] = [node];
    while (stack.length) {
        const current = stack.pop()!;
        if ("value" in current) parts.push(current.value);
        if ("childNodes" in current) {
            for (let index = current.childNodes.length - 1; index >= 0; index--)
                stack.push(current.childNodes[index]);
        }
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
}

function readTables(html: string): Table[] {
    if (Buffer.byteLength(html) > MAX_REPORT_BYTES)
        throw new Error("OPS report HTML exceeds 10 MiB.");
    const document = parse(html, { sourceCodeLocationInfo: true });
    return elements(document, "table").map((table) => {
        if (
            !table.sourceCodeLocation?.endTag ||
            elements(table, "table").length
        ) {
            throw new Error("Malformed or nested OPS report tables.");
        }
        return elements(table, "tr").map((row) =>
            row.childNodes
                .filter(
                    (node): node is Element =>
                        "tagName" in node &&
                        ["td", "th"].includes(node.tagName),
                )
                .map((cell) => ({
                    text: text(cell),
                    href: elements(cell, "a")
                        .map(
                            (anchor) =>
                                anchor.attrs.find(
                                    (attribute) => attribute.name === "href",
                                )?.value,
                        )
                        .find(Boolean),
                })),
        );
    });
}

function headers(table: Table): string[] {
    return (table[0] ?? []).map((cell) => cell.text.toLowerCase());
}

function previews(tables: Table[]): Map<string, string> {
    const result = new Map<string, string>();
    for (const table of tables) {
        const names = headers(table);
        const file = names.indexOf("file");
        const preview = names.indexOf("preview url");
        if (file < 0 || preview < 0) continue;
        for (const row of table.slice(1)) {
            if (row.length !== names.length)
                throw new Error("Malformed OPS preview row.");
            if (row[preview].href && row[file].text)
                result.set(row[file].text, row[preview].href);
        }
    }
    return result;
}

function severity(value: string): BuildDiagnostic["severity"] {
    switch (value.toLowerCase()) {
        case "error":
            return "Error";
        case "warning":
            return "Warning";
        case "suggestion":
            return "Suggestion";
        default:
            throw new Error("Unrecognized OPS diagnostic severity.");
    }
}

function diagnostics(tables: Table[]): BuildDiagnostic[] {
    const detailed = tables.filter((table) => {
        const names = headers(table);
        return (
            names.includes("severity") ||
            names.includes("message") ||
            names.includes("line, column")
        );
    });
    if (detailed.length) {
        return detailed.flatMap((table) => {
            const names = headers(table);
            const file = names.indexOf("file");
            const message = names.indexOf("message");
            const level = names.indexOf("severity");
            const location = names.findIndex(
                (name) => name === "line, column" || name === "line",
            );
            if (file < 0 || message < 0 || level < 0)
                throw new Error("Unrecognized OPS diagnostic table layout.");
            return table.slice(1).map((row) => {
                if (row.length !== names.length || !row[message].text)
                    throw new Error("Malformed OPS diagnostic row.");
                const match =
                    location < 0
                        ? null
                        : row[location].text.match(/^(\d+)(?:\s*,\s*\d+)?$/);
                const line =
                    match && Number(match[1]) > 0 ? Number(match[1]) : null;
                return {
                    path: row[file].text || null,
                    line,
                    severity: severity(row[level].text),
                    message: row[message].text,
                };
            });
        });
    }

    const result: BuildDiagnostic[] = [];
    let recognized = false;
    for (const table of tables) {
        const names = headers(table);
        const file = names.indexOf("file");
        const status = names.indexOf("status");
        const details = names.indexOf("details");
        if (file < 0 || status < 0 || details < 0) continue;
        recognized = true;
        for (const row of table.slice(1)) {
            if (
                row.length !== names.length ||
                !row[file].text ||
                !/^(success|succeeded|passed|pass|updated|unchanged|skipped|deleted|warning|error|suggestion|failure|failed)$/i.test(
                    row[status].text,
                )
            ) {
                throw new Error(
                    "Malformed OPS diagnostic row or unrecognized status.",
                );
            }
            const detail = row[details].text;
            const pattern =
                /Line\s+(\d+)\s*:\s*\[(Error|Warning|Suggestion)\]\s*([\s\S]*?)(?=\s+Line\s+\d+\s*:\s*\[(?:Error|Warning|Suggestion)\]|$)/gi;
            const matches = [...detail.matchAll(pattern)];
            for (const match of matches) {
                const line = Number(match[1]);
                if (!Number.isSafeInteger(line) || line < 1)
                    throw new Error("Invalid OPS diagnostic line.");
                result.push({
                    path: row[file].text,
                    line,
                    severity: severity(match[2]),
                    message: match[3].trim(),
                });
            }
            if (!matches.length && detail) {
                const state = row[status].text.toLowerCase();
                const level = /error|fail/.test(state)
                    ? "Error"
                    : /warning/.test(state)
                      ? "Warning"
                      : /suggestion/.test(state)
                        ? "Suggestion"
                        : undefined;
                if (!level)
                    throw new Error("Unrecognized OPS diagnostic details.");
                result.push({
                    path: row[file].text,
                    line: null,
                    severity: level,
                    message: detail,
                });
            } else if (
                !matches.length &&
                /error|fail|warning|suggestion/i.test(row[status].text)
            ) {
                throw new Error("OPS diagnostic row has no details.");
            } else if (matches.length && detail.replace(pattern, "").trim()) {
                throw new Error("Partially recognized OPS diagnostic details.");
            }
        }
    }
    if (!recognized)
        throw new Error(
            "Unrecognized OPS report layout: expected diagnostic table headers.",
        );
    return result;
}

function repositoryFromLink(
    value: string,
    kind: "commit" | "tree",
): { repository: string; suffix: string } {
    const url = new URL(value);
    const match = url.pathname.match(
        /^\/([\w-]+\/[\w.-]+)\/(commit|tree)\/(.+)$/,
    );
    if (
        url.protocol !== "https:" ||
        url.hostname !== "github.com" ||
        url.username ||
        url.password ||
        url.port ||
        !match ||
        match[2] !== kind
    ) {
        throw new Error("Invalid OPS report source identity link.");
    }
    return { repository: match[1], suffix: match[3] };
}

function identity(tables: Table[]): ReportIdentity | undefined {
    const rows = tables.flat();
    const commits = rows.filter(
        (row) => row[0]?.text.toLowerCase() === "git commit",
    );
    const repositories = rows.filter(
        (row) => row[0]?.text.toLowerCase() === "git repository (branch)",
    );
    if (!commits.length && !repositories.length) return undefined;
    if (
        commits.length !== 1 ||
        commits[0].length !== 2 ||
        repositories.length > 1
    )
        throw new Error("Malformed OPS report source identity.");
    const commit = commits[0][1];
    if (!/^[a-f0-9]{40}$/.test(commit.text))
        throw new Error("Invalid OPS report commit SHA.");
    let sourceRepository: string | undefined;
    if (commit.href) {
        const source = repositoryFromLink(commit.href, "commit");
        if (source.suffix !== commit.text)
            throw new Error("OPS report commit text and link disagree.");
        sourceRepository = source.repository;
    }
    if (repositories.length) {
        if (repositories[0].length !== 2 || !repositories[0][1].href)
            throw new Error("Malformed OPS report repository metadata.");
        const source = repositoryFromLink(repositories[0][1].href, "tree");
        if (
            sourceRepository &&
            sourceRepository.toLowerCase() !== source.repository.toLowerCase()
        )
            throw new Error(
                "OPS report source repository identities disagree.",
            );
        sourceRepository = source.repository;
    }
    return { headSha: commit.text, sourceRepository };
}

export function parseBuildReport(html: string) {
    const tables = readTables(html);
    const parsedDiagnostics = diagnostics(tables);
    if (!parsedDiagnostics.length) {
        for (const table of tables) {
            const names = headers(table);
            const status = names.indexOf("status");
            const counts = ["error", "warning", "suggestion"].map((name) =>
                names.indexOf(name),
            );
            const hasCounts = counts.every((index) => index >= 0);
            if (
                hasCounts &&
                table
                    .slice(1)
                    .some(
                        (row) =>
                            row.length !== names.length ||
                            counts.some(
                                (index) =>
                                    !/^\d+$/.test(row[index]?.text ?? ""),
                            ),
                    )
            )
                throw new Error("Malformed OPS diagnostic counts.");
            const declaresDiagnostics = table
                .slice(1)
                .some(
                    (row) =>
                        (status >= 0 &&
                            /error|fail|warning|suggestion/i.test(
                                row[status]?.text ?? "",
                            )) ||
                        (hasCounts &&
                            counts.some(
                                (index) => Number(row[index]?.text) > 0,
                            )),
                );
            if (declaresDiagnostics)
                throw new Error(
                    "OPS report declares diagnostics but no supported diagnostics were parsed.",
                );
        }
    }
    return {
        previewLinks: previews(tables),
        diagnostics: parsedDiagnostics,
        identity: identity(tables),
    };
}

export function extractPreviewLinksFromBuildReport(
    html: string,
): Map<string, string> {
    return previews(readTables(html));
}

export function extractDiagnosticsFromBuildReport(
    html: string,
): BuildDiagnostic[] {
    return diagnostics(readTables(html));
}
