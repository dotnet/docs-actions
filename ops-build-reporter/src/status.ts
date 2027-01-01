import { getInput, setFailed } from "@actions/core";
import { publishStatusReport } from "./status-publisher";

async function run(): Promise<void> {
    try {
        await publishStatusReport(getInput("repo_token", { required: true }));
    } catch (error: unknown) {
        setFailed(error instanceof Error ? error.message : String(error));
    }
}

run();
