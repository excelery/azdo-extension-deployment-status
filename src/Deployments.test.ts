import { describe, expect, it } from "vitest";

import { DeploymentRecord, PipelineConfig, mappingFor } from "./Contracts";
import {
    byMostRecent,
    configsByPipeline,
    firstDeployments,
    groupDeployments,
    latestAttempts,
    mappedEnvironments,
    olderThanRuns,
    orderGroups,
    relativeTime,
    shownDeployments,
    toDeploymentRecords,
} from "./Deployments";

function config(overrides: Partial<PipelineConfig> = {}): PipelineConfig {
    return {
        id: "proj-1",
        definitionId: 1,
        enabled: true,
        environments: {},
        ...overrides,
    };
}

function record(overrides: Partial<DeploymentRecord> = {}): DeploymentRecord {
    return {
        projectId: "proj",
        environmentId: 10,
        recordId: 1,
        environmentName: "prod",
        stageName: "Deploy",
        definitionId: 1,
        pipelineName: "Pipeline",
        runId: 100,
        runName: "1.0.0",
        result: "succeeded",
        finishTime: "2026-09-01T12:00:00Z",
        ...overrides,
    };
}

describe("toDeploymentRecords", () => {
    const environment = { environmentId: 10, environmentName: "prod" };
    const raw = {
        stageName: "Deploy",
        definition: { id: 1, name: "Pipeline" },
        owner: { id: 100, name: "1.0.0" },
        result: "succeeded",
        finishTime: "2026-09-01T12:00:00Z",
    };

    it("keeps only records for the requested runs", () => {
        const other = { ...raw, owner: { id: 999, name: "9.9.9" } };
        const out = toDeploymentRecords(environment, [raw, other], [100]);
        expect(out.map((r) => r.runId)).toEqual([100]);
    });

    it("stamps the environment onto each record", () => {
        const [out] = toDeploymentRecords(environment, [raw], [100]);
        expect(out.environmentId).toBe(10);
        expect(out.environmentName).toBe("prod");
    });

    // Succeeded is 0 in the TaskResult enum; an earlier version used a
    // truthiness check and reported every success as a failure.
    it("maps every known result string", () => {
        const cases: Array<[string, DeploymentRecord["result"]]> = [
            ["succeeded", "succeeded"],
            ["partiallySucceeded", "partiallySucceeded"],
            ["failed", "failed"],
            ["canceled", "canceled"],
            ["skipped", "skipped"],
            ["abandoned", "canceled"],
        ];

        for (const [input, expected] of cases) {
            const [out] = toDeploymentRecords(environment, [{ ...raw, result: input }], [100]);
            expect(out.result, input).toBe(expected);
        }
    });

    it("falls back to unknown for an unrecognised or missing result", () => {
        expect(toDeploymentRecords(environment, [{ ...raw, result: "weird" }], [100])[0].result).toBe("unknown");
        expect(toDeploymentRecords(environment, [{ ...raw, result: undefined }], [100])[0].result).toBe("unknown");
    });

    it("drops records without an owner or definition", () => {
        const noOwner = { ...raw, owner: undefined };
        const noDefinition = { ...raw, definition: undefined };
        expect(toDeploymentRecords(environment, [noOwner, noDefinition], [100])).toEqual([]);
    });
});

describe("mappingFor", () => {
    it("returns the mapping for an enabled, mapped environment", () => {
        const c = config({ environments: { "10": { enabled: true, deploymentType: "production" } } });
        expect(mappingFor(c, 10)?.deploymentType).toBe("production");
    });

    it("returns nothing when reporting is off for the pipeline", () => {
        const c = config({
            enabled: false,
            environments: { "10": { enabled: true, deploymentType: "production" } },
        });
        expect(mappingFor(c, 10)).toBeUndefined();
    });

    it("returns nothing for a disabled or unmapped environment", () => {
        const disabled = config({ environments: { "10": { enabled: false, deploymentType: "production" } } });
        const unmapped = config({ environments: { "10": { enabled: true, deploymentType: "unmapped" } } });
        expect(mappingFor(disabled, 10)).toBeUndefined();
        expect(mappingFor(unmapped, 10)).toBeUndefined();
    });

    it("returns nothing for an unknown environment or missing config", () => {
        expect(mappingFor(config(), 10)).toBeUndefined();
        expect(mappingFor(undefined, 10)).toBeUndefined();
    });
});

describe("mappedEnvironments", () => {
    it("collects enabled, mapped environments across pipelines", () => {
        const configs = new Map<string, PipelineConfig>([
            ["proj-1", config({ definitionId: 1, environments: { "10": { enabled: true, deploymentType: "production", environmentName: "prod" } } })],
            ["proj-2", config({ id: "proj-2", definitionId: 2, environments: { "20": { enabled: true, deploymentType: "development", environmentName: "dev" } } })],
        ]);

        expect(mappedEnvironments(configs).map((e) => e.environmentId).sort()).toEqual([10, 20]);
    });

    it("de-duplicates an environment shared by two pipelines", () => {
        const shared = { enabled: true, deploymentType: "production" as const, environmentName: "prod" };
        const configs = new Map<string, PipelineConfig>([
            ["proj-1", config({ definitionId: 1, environments: { "10": shared } })],
            ["proj-2", config({ id: "proj-2", definitionId: 2, environments: { "10": shared } })],
        ]);

        expect(mappedEnvironments(configs)).toHaveLength(1);
    });

    it("skips disabled pipelines and unmapped environments", () => {
        const configs = new Map<string, PipelineConfig>([
            ["proj-1", config({ enabled: false, environments: { "10": { enabled: true, deploymentType: "production" } } })],
            ["proj-2", config({ id: "proj-2", definitionId: 2, environments: { "20": { enabled: true, deploymentType: "unmapped" } } })],
        ]);

        expect(mappedEnvironments(configs)).toEqual([]);
    });
});

describe("groupDeployments", () => {
    const configs = new Map<string, PipelineConfig>([
        ["proj-1", config({ definitionId: 1, environments: { "10": { enabled: true, deploymentType: "production" }, "11": { enabled: true, deploymentType: "production" } } })],
        ["proj-2", config({ id: "proj-2", definitionId: 2, environments: { "20": { enabled: true, deploymentType: "development" } } })],
    ]);

    it("groups by deployment type", () => {
        const groups = groupDeployments(
            [record(), record({ definitionId: 2, environmentId: 20, runId: 200 })],
            configs
        );
        expect(groups.map((g) => g.deploymentType).sort()).toEqual(["development", "production"]);
    });

    it("drops records whose environment is not mapped", () => {
        expect(groupDeployments([record({ environmentId: 99 })], configs)).toEqual([]);
    });

    it("drops records from a pipeline with no configuration", () => {
        expect(groupDeployments([record({ definitionId: 77 })], configs)).toEqual([]);
    });

    it("puts the most recent deployment first and exposes it as latest", () => {
        const older = record({ runId: 1, runName: "old", finishTime: "2026-09-01T00:00:00Z" });
        const newer = record({ runId: 2, runName: "new", finishTime: "2026-09-10T00:00:00Z", environmentId: 11 });

        const [group] = groupDeployments([older, newer], configs);
        const pipeline = group.pipelines[0];

        expect(pipeline.latest.runName).toBe("new");
        expect(pipeline.history.map((r) => r.runName)).toEqual(["new", "old"]);
    });

    it("does not mutate the input order", () => {
        const older = record({ runId: 1, finishTime: "2026-09-01T00:00:00Z" });
        const newer = record({ runId: 2, finishTime: "2026-09-10T00:00:00Z" });
        const input = [older, newer];

        groupDeployments(input, configs);

        expect(input[0].runId).toBe(1);
    });
});

describe("latestAttempts", () => {
    it("keeps only the most recent attempt of a rerun stage", () => {
        const first = record({ recordId: 1, finishTime: "2026-10-08T10:00:00Z" });
        const rerun = record({ recordId: 2, finishTime: "2026-10-08T11:00:00Z" });

        expect(latestAttempts([rerun, first])).toEqual([rerun]);
    });

    it("counts a rerun still in progress as the most recent", () => {
        const first = record({ recordId: 1 });
        const rerun = record({ recordId: 2, result: "inProgress", finishTime: "" });

        expect(latestAttempts([first, rerun])).toEqual([rerun]);
    });

    it("keeps different runs, stages and environments apart", () => {
        const records = [
            record(),
            record({ runId: 101 }),
            record({ stageName: "Other" }),
            record({ environmentId: 11 }),
        ];

        expect(latestAttempts(records)).toHaveLength(4);
    });
});

describe("groupDeployments shows a rerun once", () => {
    it("counts a rerun stage once in the history", () => {
        const configs = new Map<string, PipelineConfig>([
            ["proj-1", config({ definitionId: 1, environments: { "10": { enabled: true, deploymentType: "production" } } })],
        ]);
        const [group] = groupDeployments(
            [
                record({ recordId: 1, finishTime: "2026-10-08T10:00:00Z" }),
                record({ recordId: 2, finishTime: "2026-10-08T11:00:00Z" }),
            ],
            configs
        );

        expect(group.pipelines[0].history.map((r) => r.recordId)).toEqual([2]);
    });
});

describe("orderGroups", () => {
    it("orders production, staging, development regardless of input order", () => {
        const groups = [
            { deploymentType: "development" as const, pipelines: [] },
            { deploymentType: "production" as const, pipelines: [] },
            { deploymentType: "staging" as const, pipelines: [] },
        ];

        expect(orderGroups(groups).map((g) => g.deploymentType)).toEqual([
            "production",
            "staging",
            "development",
        ]);
    });

    it("omits types with no deployments", () => {
        const groups = [{ deploymentType: "development" as const, pipelines: [] }];
        expect(orderGroups(groups).map((g) => g.deploymentType)).toEqual(["development"]);
    });
});

describe("relativeTime", () => {
    const now = Date.parse("2026-09-30T12:00:00Z");

    it("uses the built-in control's short form within a day", () => {
        expect(relativeTime("2026-09-30T11:59:30Z", now)).toBe("Just now");
        expect(relativeTime("2026-09-30T11:30:00Z", now)).toBe("30m ago");
        expect(relativeTime("2026-09-30T09:00:00Z", now)).toBe("3h ago");
    });

    it("switches to a month and day after a day, adding the year only when it differs", () => {
        const recent = relativeTime("2026-09-28T12:00:00Z", now);
        expect(recent).toContain("28");
        expect(recent).not.toContain("2026");
        expect(relativeTime("2025-12-31T12:00:00Z", now)).toContain("2025");
    });

    it("returns empty for an unparseable timestamp", () => {
        expect(relativeTime("", now)).toBe("");
        expect(relativeTime("not a date", now)).toBe("");
    });
});

describe("configsByPipeline", () => {
    it("keeps every project's configs, keyed by project and definition id", () => {
        const configs = configsByPipeline([
            config({ id: "project-a-5", definitionId: 5 }),
            config({ id: "project-b-5", definitionId: 5, enabled: false }),
            config({ id: "project-a-7", definitionId: 7 }),
        ]);

        expect(Array.from(configs.keys()).sort()).toEqual(["project-a-5", "project-a-7", "project-b-5"]);
        expect(configs.get("project-b-5")!.enabled).toBe(false);
    });

    it("skips documents whose id does not end with their definition id", () => {
        const configs = configsByPipeline([
            config({ id: "project-a-6", definitionId: 5 }),
            config({ id: "-5", definitionId: 5 }),
        ]);

        expect(configs.size).toBe(0);
    });
});

describe("pipelines in other projects", () => {
    const configs = configsByPipeline([
        config({ id: "work-1", definitionId: 1, environments: { "10": { enabled: true, deploymentType: "development" } } }),
        config({ id: "other-1", definitionId: 1, environments: { "10": { enabled: true, deploymentType: "production" } } }),
    ]);

    it("reads each mapped environment from its own project", () => {
        const environments = mappedEnvironments(configs).map((e) => `${e.projectId}:${e.environmentId}`).sort();

        expect(environments).toEqual(["other:10", "work:10"]);
    });

    it("stamps the environment's project onto each record", () => {
        const [out] = toDeploymentRecords(
            { projectId: "other", environmentId: 10, environmentName: "prod" },
            [{ definition: { id: 1, name: "P" }, owner: { id: 100, name: "1" } }],
            [100]
        );

        expect(out.projectId).toBe("other");
    });

    it("keeps pipelines with the same definition id in different projects apart", () => {
        const groups = groupDeployments(
            [record({ projectId: "work", runId: 100 }), record({ projectId: "other", runId: 200 })],
            configs
        );

        expect(groups.map((g) => [g.deploymentType, g.pipelines[0].projectId]).sort()).toEqual([
            ["development", "work"],
            ["production", "other"],
        ]);
    });
});

describe("unfinished deployments", () => {
    it("maps a record with no result and no finish time to inProgress", () => {
        const [mapped] = toDeploymentRecords(
            { environmentId: 10, environmentName: "prod" },
            [{ definition: { id: 1, name: "P" }, owner: { id: 100, name: "1" } }],
            [100]
        );

        expect(mapped.result).toBe("inProgress");
    });

    it("keeps unknown for a finished record with an unrecognised result", () => {
        const [mapped] = toDeploymentRecords(
            { environmentId: 10, environmentName: "prod" },
            [
                {
                    definition: { id: 1, name: "P" },
                    owner: { id: 100, name: "1" },
                    result: "somethingNew",
                    finishTime: "2026-09-01T12:00:00Z",
                },
            ],
            [100]
        );

        expect(mapped.result).toBe("unknown");
    });

    it("treats an unfinished deployment as the latest, whatever the API order", () => {
        const finished = record({ runId: 100, finishTime: "2026-09-01T12:00:00Z" });
        const running = record({ runId: 101, environmentId: 11, finishTime: "", result: "inProgress" });
        const configs = new Map([
            [
                "proj-1",
                config({
                    environments: {
                        "10": { enabled: true, deploymentType: "production" },
                        "11": { enabled: true, deploymentType: "production" },
                    },
                }),
            ],
        ]);

        for (const records of [[finished, running], [running, finished]]) {
            const [group] = groupDeployments(records, configs);
            expect(group.pipelines[0].latest.runId).toBe(101);
            expect(group.pipelines[0].history.map((r) => r.runId)).toEqual([101, 100]);
        }
    });

    it("breaks finish time ties by run id, newest first", () => {
        const sorted = [record({ runId: 1 }), record({ runId: 3 }), record({ runId: 2 })].sort(
            byMostRecent
        );

        expect(sorted.map((r) => r.runId)).toEqual([3, 2, 1]);
    });
});

describe("shownDeployments", () => {
    const running = record({ runId: 101, finishTime: "", result: "inProgress" });
    const waiting = record({ runId: 102, recordId: 0, finishTime: "", result: "waitingForApproval" });
    const held = record({ runId: 103, recordId: 0, finishTime: "", result: "waiting" });
    const finished = record({ runId: 100 });

    it("keeps running and waiting deployments when the pipeline shows all deployments", () => {
        const configs = new Map([["proj-1", config()]]);
        expect(shownDeployments([finished, running, waiting, held], configs)).toEqual([finished, running, waiting, held]);
    });

    it("keeps only completed deployments otherwise", () => {
        for (const shown of ["completedDeployments", "completedRuns"] as const) {
            const configs = new Map([["proj-1", config({ deploymentsShown: shown })]]);
            expect(shownDeployments([finished, running, waiting, held], configs)).toEqual([finished]);
        }
    });
});

describe("olderThanRuns", () => {
    it("is true once every record on a page belongs to a run older than all wanted runs", () => {
        expect(olderThanRuns([{ owner: { id: 40, name: "" } }, { owner: { id: 45, name: "" } }], [50, 60])).toBe(
            true
        );
    });

    it("is false while a page still holds a record for a wanted or newer run", () => {
        expect(olderThanRuns([{ owner: { id: 40, name: "" } }, { owner: { id: 55, name: "" } }], [50, 60])).toBe(
            false
        );
    });

    it("is false for an empty page, which says nothing about age", () => {
        expect(olderThanRuns([], [50])).toBe(false);
    });
});

describe("record id", () => {
    it("keeps the environment deployment record id, or 0 when missing", () => {
        const environment = { environmentId: 10, environmentName: "prod" };
        const base = { definition: { id: 1, name: "P" }, owner: { id: 100, name: "1" } };
        const [withId, withoutId] = toDeploymentRecords(environment, [{ ...base, id: 1001 }, base], [100]);

        expect(withId.recordId).toBe(1001);
        expect(withoutId.recordId).toBe(0);
    });
});

describe("configsByPipeline skips settings saved outside a project", () => {
    it("skips configs saved without a project", () => {
        expect(configsByPipeline([config({ id: "unknown-1", definitionId: 1 })]).size).toBe(0);
    });
});

describe("firstDeployments", () => {
    it("keeps the first successful run per environment and drops the later runs that inherit the work item", () => {
        const records = [
            record({ runId: 30, runName: "c" }),
            record({ runId: 10, runName: "a" }),
            record({ runId: 20, runName: "b" }),
        ];

        expect(firstDeployments(records).map((r) => r.runName)).toEqual(["a"]);
    });

    it("prefers a later success over an earlier failure", () => {
        const failed = record({ runId: 10, runName: "failed", result: "failed" });
        const fixed = record({ runId: 20, runName: "fixed" });

        expect(firstDeployments([failed, fixed]).map((r) => r.runName)).toEqual(["fixed"]);
    });

    it("counts a partially succeeded deployment as a success", () => {
        const partial = record({ runId: 10, runName: "partial", result: "partiallySucceeded" });
        const later = record({ runId: 20, runName: "later" });

        expect(firstDeployments([later, partial]).map((r) => r.runName)).toEqual(["partial"]);
    });

    it("keeps a run waiting for a check over a failed one", () => {
        const failed = record({ runId: 10, runName: "failed", result: "failed" });
        const held = record({ runId: 20, runName: "held", result: "waiting", finishTime: "", recordId: 0 });
        expect(firstDeployments([failed, held]).map((r) => r.runName)).toEqual(["held"]);
    });

    it("shows the earliest run waiting for an approval when nothing succeeded in the environment", () => {
        const waiting = [20, 10, 30].map((runId) =>
            record({ runId, runName: `run ${runId}`, result: "waitingForApproval", finishTime: "", recordId: 0 })
        );

        expect(firstDeployments(waiting).map((r) => r.runName)).toEqual(["run 10"]);
    });

    it("shows a running deployment when nothing succeeded, before a failed one", () => {
        const failed = record({ runId: 10, runName: "failed", result: "failed" });
        const running = record({ runId: 20, runName: "running", result: "inProgress", finishTime: "" });

        expect(firstDeployments([failed, running]).map((r) => r.runName)).toEqual(["running"]);
    });

    it("shows the earliest failed deployment when the environment has nothing else", () => {
        const records = [20, 10].map((runId) => record({ runId, runName: `run ${runId}`, result: "failed" }));

        expect(firstDeployments(records).map((r) => r.runName)).toEqual(["run 10"]);
    });

    it("keeps environments and stages apart", () => {
        const records = [
            record({ environmentId: 10, runId: 10 }),
            record({ environmentId: 10, runId: 20 }),
            record({ environmentId: 11, runId: 20 }),
            record({ environmentId: 10, runId: 20, stageName: "Other" }),
        ];

        expect(firstDeployments(records)).toHaveLength(3);
    });

    it("keeps pipelines apart, also when their environments share an id in different projects", () => {
        const records = [
            record({ projectId: "a", definitionId: 1, environmentId: 10, runId: 10 }),
            record({ projectId: "b", definitionId: 1, environmentId: 10, runId: 20 }),
            record({ projectId: "a", definitionId: 2, environmentId: 10, runId: 30 }),
        ];

        expect(firstDeployments(records)).toHaveLength(3);
    });

    it("does not count a canceled, skipped or unknown deployment as a deployment", () => {
        for (const result of ["canceled", "skipped", "unknown"] as const) {
            const early = record({ runId: 10, runName: result, result });
            const later = record({ runId: 20, runName: "later" });

            expect(firstDeployments([early, later]).map((r) => r.runName)).toEqual(["later"]);
        }
    });

    it("returns nothing for no records", () => {
        expect(firstDeployments([])).toEqual([]);
    });

    it("does not mutate its input", () => {
        const input = [record({ runId: 20 }), record({ runId: 10 })];

        firstDeployments(input);

        expect(input.map((r) => r.runId)).toEqual([20, 10]);
    });
});

describe("groupDeployments shows the first deployment per environment", () => {
    const configs = new Map<string, PipelineConfig>([
        [
            "proj-1",
            config({
                definitionId: 1,
                environments: {
                    "10": { enabled: true, deploymentType: "development", environmentName: "alpha" },
                    "11": { enabled: true, deploymentType: "production", environmentName: "prod" },
                },
            }),
        ],
    ]);

    it("lists a work item once per environment although many later runs inherit it", () => {
        const inherited = [10, 20, 30].map((runId) =>
            record({ runId, runName: `run ${runId}`, environmentId: 10, environmentName: "alpha" })
        );
        const waiting = [20, 30].map((runId) =>
            record({ runId, runName: `run ${runId}`, environmentId: 11, result: "waitingForApproval", finishTime: "", recordId: 0 })
        );

        const groups = groupDeployments([...inherited, ...waiting], configs);
        const rows = groups.flatMap((group) => group.pipelines.flatMap((pipeline) => pipeline.history));

        expect(rows.map((r) => `${r.environmentName}:${r.runName}`).sort()).toEqual(["alpha:run 10", "prod:run 20"]);
    });
});
