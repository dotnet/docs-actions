export type OpsStatus = {
    id: number;
    context: string;
    state: string;
    target_url?: string | null;
    creator: { id: number } | null;
};

export const OPS_CREATOR_ID = 113403604;

export function latestTrustedStatus<T extends OpsStatus>(
    statuses: T[],
    expectedContext: string,
): T | undefined {
    if (!expectedContext.trim()) {
        throw new Error("A status context is required.");
    }
    return statuses
        .filter(
            (status) =>
                status.context === expectedContext &&
                status.creator !== null &&
                status.creator.id === OPS_CREATOR_ID &&
                Number.isSafeInteger(status.id) &&
                status.id > 0,
        )
        .reduce<T | undefined>(
            (latest, status) =>
                !latest || status.id > latest.id ? status : latest,
            undefined,
        );
}
