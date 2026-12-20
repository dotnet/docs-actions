import * as https from "https";
import { MAX_REPORT_BYTES, validateUrl } from "./report";

export async function downloadUrl(
    url: string,
    redirects = 0,
    deadline = Date.now() + 30_000,
): Promise<string> {
    validateUrl(url, "report");
    const remaining = deadline - Date.now();
    if (redirects > 5 || remaining <= 0) {
        throw new Error(
            "OPS report exceeded its redirect or overall time budget.",
        );
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await new Promise<string>((resolve, reject) => {
            // No GitHub credentials or caller-provided headers reach OPS.
            const request = https.get(url, (response) => {
                response.on("error", reject);
                response.on("aborted", () =>
                    reject(new Error("OPS report response was aborted.")),
                );
                const status = response.statusCode ?? 0;
                if (
                    status >= 300 &&
                    status < 400 &&
                    response.headers.location
                ) {
                    response.resume();
                    downloadUrl(
                        new URL(response.headers.location, url).href,
                        redirects + 1,
                        deadline,
                    ).then(resolve, reject);
                    return;
                }
                if (status < 200 || status >= 300) {
                    response.resume();
                    reject(
                        new Error(
                            `OPS report download failed with HTTP ${status}.`,
                        ),
                    );
                    return;
                }
                const chunks: Buffer[] = [];
                let bytes = 0;
                response.on("data", (chunk: Buffer | string) => {
                    const buffer = Buffer.isBuffer(chunk)
                        ? chunk
                        : Buffer.from(chunk);
                    bytes += buffer.length;
                    if (bytes > MAX_REPORT_BYTES) {
                        response.destroy(
                            new Error("OPS report HTML exceeds 10 MiB."),
                        );
                        return;
                    }
                    chunks.push(buffer);
                });
                response.on("end", () => {
                    const length = response.headers["content-length"];
                    if (
                        response.complete === false ||
                        (length !== undefined && Number(length) !== bytes)
                    ) {
                        reject(
                            new Error("OPS report response ended prematurely."),
                        );
                        return;
                    }
                    resolve(Buffer.concat(chunks).toString("utf8"));
                });
            });
            const timeout = () => {
                const error = new Error("OPS report download timed out.");
                request.destroy(error);
                reject(error);
            };
            request.setTimeout(remaining, timeout);
            timer = setTimeout(timeout, remaining);
            request.on("error", reject);
        });
    } finally {
        if (timer) clearTimeout(timer);
    }
}
