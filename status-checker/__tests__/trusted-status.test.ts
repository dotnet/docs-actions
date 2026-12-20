import { describe, expect, it } from "@jest/globals";
import { latestTrustedStatus } from "../src/trusted-status";

describe("trusted OPS status selection", () => {
    it("uses the highest trusted status ID irrespective of API page ordering", () => {
        const status = {
            id: 100,
            context: "OpenPublishing.Build",
            state: "success",
            creator: { id: 113403604 },
        };
        expect(
            latestTrustedStatus(
                [
                    { ...status, id: 500, creator: { id: 999 } },
                    { ...status, id: 101, state: "pending" },
                    status,
                    { ...status, id: 999, context: "other" },
                    { ...status, id: 1000, creator: null },
                ],
                status.context,
            )?.state,
        ).toBe("pending");
    });
    it("does not accept a matching context from another creator", () => {
        expect(
            latestTrustedStatus(
                [
                    {
                        id: 100,
                        context: "OpenPublishing.Build",
                        state: "success",
                        creator: { id: 999 },
                    },
                ],
                "OpenPublishing.Build",
            ),
        ).toBeUndefined();
    });
});
