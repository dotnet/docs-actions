import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { PassThrough } from "stream";
import { downloadUrl } from "../src/download";
import { MAX_REPORT_BYTES } from "../src/report";

jest.mock("https", () => ({ get: (...args: unknown[]) => mockGet(...args) }));
const mockGet = jest.fn<(...args: unknown[]) => PassThrough>();
const host = "https://buildapi.docs.microsoft.com";
type Response = PassThrough & {
    statusCode: number;
    headers: Record<string, string>;
    complete?: boolean;
};
let responses: Response[];
let finish: (response: Response) => void;
const response = (statusCode = 200, headers = {}): Response =>
    Object.assign(new PassThrough(), { statusCode, headers });

beforeEach(() => {
    responses = [response()];
    finish = (stream) => stream.end("<html>Report</html>");
    mockGet.mockImplementation((_url, callback) => {
        const stream = responses.shift();
        if (!stream || typeof callback !== "function")
            throw new Error("Unexpected request");
        callback(stream);
        process.nextTick(() => finish(stream));
        return Object.assign(new PassThrough(), { setTimeout: jest.fn() });
    });
});

describe("bounded credential-free report downloads", () => {
    it("follows reviewed same-host redirects without forwarding headers or credentials", async () => {
        responses = [response(302, { location: "/next" }), response()];
        expect(await downloadUrl(`${host}/report`)).toBe("<html>Report</html>");
        expect(mockGet.mock.calls.map((call) => call[0])).toEqual([
            `${host}/report`,
            `${host}/next`,
        ]);
        for (const call of mockGet.mock.calls) {
            expect(call).toHaveLength(2);
            expect(typeof call[1]).toBe("function");
        }
    });
    it.each([
        "http://buildapi.docs.microsoft.com/report",
        "https://evil.example/report",
        "https://buildapi.docs.microsoft.com.evil.example/report",
        "https://buildapi.docs.microsoft.com:8443/report",
        "https://user:pass@buildapi.docs.microsoft.com/report",
    ])(
        "rejects initial and redirected destinations: %s",
        async (destination) => {
            await expect(downloadUrl(destination)).rejects.toThrow();
            expect(mockGet).not.toHaveBeenCalled();
            responses = [response(302, { location: destination })];
            await expect(downloadUrl(`${host}/report`)).rejects.toThrow();
            expect(mockGet).toHaveBeenCalledTimes(1);
        },
    );
    it("limits redirect loops", async () => {
        responses = Array.from({ length: 6 }, () =>
            response(302, { location: "/again" }),
        );
        await expect(downloadUrl(`${host}/report`)).rejects.toThrow("budget");
        expect(mockGet).toHaveBeenCalledTimes(6);
    });
    it.each([403, 404, 500, 302])(
        "fails explicitly for HTTP %s",
        async (status) => {
            responses = [response(status)];
            await expect(downloadUrl(`${host}/report`)).rejects.toThrow(
                `HTTP ${status}`,
            );
        },
    );
    it("rejects oversized and premature responses", async () => {
        finish = (stream) => stream.end(Buffer.alloc(MAX_REPORT_BYTES + 1));
        await expect(downloadUrl(`${host}/report`)).rejects.toThrow("10 MiB");
        responses = [response(200, { "content-length": "500" })];
        finish = (stream) => stream.end("short");
        await expect(downloadUrl(`${host}/report`)).rejects.toThrow(
            "prematurely",
        );
        responses = [Object.assign(response(), { complete: false })];
        await expect(downloadUrl(`${host}/report`)).rejects.toThrow(
            "prematurely",
        );
    });
    it("rejects an aborted response", async () => {
        finish = (stream) => {
            stream.emit("aborted");
            stream.end();
        };
        await expect(downloadUrl(`${host}/report`)).rejects.toThrow("aborted");
    });
    it("enforces an overall timeout even when a response continues trickling data", async () => {
        jest.useFakeTimers();
        finish = (stream) => {
            stream.write("still downloading");
        };
        const result = expect(downloadUrl(`${host}/report`)).rejects.toThrow(
            "timed out",
        );
        await jest.advanceTimersByTimeAsync(30_001);
        await result;
        jest.useRealTimers();
    });
    it("does not reset the overall deadline on redirects", async () => {
        jest.useFakeTimers();
        mockGet.mockImplementation((_url, callback) => {
            const stream = response(302, { location: "/next" });
            setTimeout(() => {
                if (typeof callback !== "function")
                    throw new Error("Missing callback");
                callback(stream);
                stream.end();
            }, 16_000);
            return Object.assign(new PassThrough(), { setTimeout: jest.fn() });
        });
        const result = expect(downloadUrl(`${host}/report`)).rejects.toThrow(
            "timed out",
        );
        await jest.advanceTimersByTimeAsync(30_001);
        await result;
        // Drain the mocked late callback; the shared deadline rejects without a third request.
        await jest.runAllTimersAsync();
        expect(mockGet).toHaveBeenCalledTimes(2);
        jest.useRealTimers();
    });
});
