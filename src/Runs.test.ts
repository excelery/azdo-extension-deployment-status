import { describe, expect, it } from "vitest";

import { PipelineConfig } from "./Contracts";
import { configsByPipeline, waitingDeployments } from "./Deployments";
import {
    Run,
    WorkItem,
    buildLinkIds,
    configsOf,
    inProgressDefinitions,
    includesWorkItem,
    mapLimited,
    mergeRuns,
    repositoriesFromRelations,
    runOf,
    showsAllDeployments,
    siblingPipelines,
    siblingRuns,
    waitingStages,
} from "./Runs";

const PROJECT = "e059db8d-bce7-4cd6-a9fe-f44e0ab31c82";
const OTHER_PROJECT = "5b1c3e0a-9f3d-4a6e-8a51-6f3b2d7c9e10";
const REPO = "81c8dbe9-e95a-4b92-bfb4-69f8d2557e1d";
const OTHER_REPO = "0c4f8e2a-1d3b-4f5e-9a7c-2b6d8e0f1a3c";

function link(kind: string, id: string, project = PROJECT, repository = REPO) {
    return { rel: "ArtifactLink", url: `vstfs:///Git/${kind}/${project}%2F${repository}%2F${id}` };
}

function config(projectId: string, definitionId: number, enabled = true): PipelineConfig {
    return { id: `${projectId}-${definitionId}`, definitionId, enabled, environments: {} };
}

describe("repositoriesFromRelations", () => {
    it("takes the repositories of commit and pull request links, once each", () => {
        expect(
            repositoriesFromRelations([
                link("Commit", "73fb080120814ecdeabca1fc767a97fda12127a9"),
                link("PullRequestId", "42"),
                link("Commit", "e303e47498bfbc5fe831465e7c2555b1b45869f0", PROJECT, OTHER_REPO),
            ])
        ).toEqual([
            { projectId: PROJECT, repositoryId: REPO },
            { projectId: PROJECT, repositoryId: OTHER_REPO },
        ]);
    });

    it("ignores build links, other relations and malformed links", () => {
        expect(
            repositoriesFromRelations([
                { rel: "ArtifactLink", url: "vstfs:///Build/Build/2205" },
                { rel: "System.LinkTypes.Hierarchy-Forward", url: link("Commit", "abc").url },
                { rel: "ArtifactLink", url: `vstfs:///Git/Commit/${PROJECT}` },
                { rel: "ArtifactLink", url: "vstfs:///Git/Ref/x%2Fy%2FGBmain" },
            ])
        ).toEqual([]);
    });

    it("handles no relations", () => {
        expect(repositoriesFromRelations(undefined as any)).toEqual([]);
    });
});

describe("inProgressDefinitions", () => {
    it("keeps the enabled pipelines of the project that show runs in progress", () => {
        const configs = new Map(
            [
                config(PROJECT, 27),
                config(PROJECT, 28, false),
                config(OTHER_PROJECT, 29),
                { ...config(PROJECT, 30), deploymentsShown: "completedRuns" as const },
                { ...config(PROJECT, 31), deploymentsShown: "completedDeployments" as const },
                { ...config(PROJECT, 32), deploymentsShown: "all" as const },
            ].map((c) => [c.id, c] as [string, PipelineConfig])
        );
        expect(inProgressDefinitions(configs, PROJECT)).toEqual([27, 31, 32]);
    });
});

describe("showsAllDeployments", () => {
    const configs = new Map(
        [config(PROJECT, 27), { ...config(PROJECT, 28), deploymentsShown: "completedDeployments" as const }].map(
            (c) => [c.id, c] as [string, PipelineConfig]
        )
    );
    const build = (definitionId: number) => ({ id: 1, project: { id: PROJECT }, definition: { id: definitionId } });

    it("is true when the pipeline shows all deployments, the default", () => {
        expect(showsAllDeployments(build(27), configs)).toBe(true);
    });

    it("is false for completed deployments, or a pipeline with no settings", () => {
        expect(showsAllDeployments(build(28), configs)).toBe(false);
        expect(showsAllDeployments(build(29), configs)).toBe(false);
    });
});

describe("includesWorkItem", () => {
    it("matches the work item id, listed as a string", () => {
        expect(includesWorkItem([{ id: "601" }, { id: "339" }], 339)).toBe(true);
    });

    it("is false for another work item or no list", () => {
        expect(includesWorkItem([{ id: "601" }], 339)).toBe(false);
        expect(includesWorkItem(undefined, 339)).toBe(false);
    });
});

describe("waitingStages", () => {
    // The shape of run 2205: Test deployed, Prod waits for approval.
    const timeline = [
        { id: "s1", type: "Stage", name: "Deploy to Test", identifier: "Test", state: "completed" },
        { id: "s2", type: "Stage", name: "Deploy to Prod", identifier: "Prod", state: "pending" },
        { id: "c2", parentId: "s2", type: "Checkpoint", state: "inProgress" },
        { id: "a2", parentId: "c2", type: "Checkpoint.Approval", state: "inProgress" },
    ];

    it("names the stage of an approval in progress by its identifier", () => {
        expect(waitingStages(timeline)).toEqual([{ name: "Prod", result: "waitingForApproval" }]);
    });

    it.each(["Checkpoint.TaskCheck", "Checkpoint.ExclusiveLock", "Checkpoint.Authorization"])(
        "shows a stage held by another check, %s, as waiting",
        (type) => {
            expect(waitingStages(timeline.map((record) => (record.id === "a2" ? { ...record, type } : record)))).toEqual([
                { name: "Prod", result: "waiting" },
            ]);
        }
    );

    it("names the approval when a stage waits for an approval and another check, in any order", () => {
        const check = { id: "a3", parentId: "c2", type: "Checkpoint.TaskCheck", state: "inProgress" };
        const expected = [{ name: "Prod", result: "waitingForApproval" }];
        expect(waitingStages([...timeline, check])).toEqual(expected);
        expect(waitingStages([check, ...timeline])).toEqual(expected);
    });

    it("keeps a stage waiting while its checkpoint is in progress and the approval is given", () => {
        const given = timeline.map((record) => (record.id === "a2" ? { ...record, state: "completed" } : record));
        expect(waitingStages(given)).toEqual([{ name: "Prod", result: "waiting" }]);
    });

    it("ignores a checkpoint that is completed", () => {
        expect(
            waitingStages(
                timeline.map((record) => (record.parentId ? { ...record, state: "completed" } : record))
            )
        ).toEqual([]);
    });

    it("falls back to the stage name without an identifier", () => {
        expect(
            waitingStages(
                timeline.map((record) => (record.id === "s2" ? { ...record, identifier: null } : record))
            )
        ).toEqual([{ name: "Deploy to Prod", result: "waitingForApproval" }]);
    });

    it("ignores an approval without a stage, and parent cycles", () => {
        expect(
            waitingStages([
                { id: "a", parentId: "b", type: "Checkpoint.Approval", state: "inProgress" },
                { id: "b", parentId: "a", type: "Checkpoint" },
            ])
        ).toEqual([]);
        expect(waitingStages(undefined)).toEqual([]);
    });
});

describe("mapLimited", () => {
    it("keeps the order and never has more than the limit in flight", async () => {
        let inFlight = 0;
        let most = 0;
        const results = await mapLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
            inFlight++;
            most = Math.max(most, inFlight);
            await new Promise((resolve) => setTimeout(resolve, (8 - n) % 3));
            inFlight--;
            return n * 10;
        });

        expect(results).toEqual([10, 20, 30, 40, 50, 60, 70]);
        expect(most).toBe(3);
    });

    it("handles no items", async () => {
        expect(await mapLimited([], 6, async (n: number) => n)).toEqual([]);
    });
});

describe("buildLinkIds", () => {
    const link = (url: string, name = "Integrated in build") => ({
        rel: "ArtifactLink",
        url,
        attributes: { name },
    });

    it("reads build ids from Integrated in build links", () => {
        expect(buildLinkIds([link("vstfs:///Build/Build/42")])).toEqual([42]);
    });

    it("ignores other artifact link types", () => {
        const relations = [
            link("vstfs:///Build/Build/1", "Build"),
            link("vstfs:///Build/Build/2", "Found in build"),
            link("vstfs:///Git/Commit/abc", "Fixed in Commit"),
        ];
        expect(buildLinkIds(relations)).toEqual([]);
    });

    it("ignores non-artifact relations", () => {
        expect(buildLinkIds([{ rel: "System.LinkTypes.Related", url: "x" }])).toEqual([]);
    });

    it("de-duplicates repeated build ids", () => {
        const relations = [link("vstfs:///Build/Build/7"), link("vstfs:///Build/Build/7")];
        expect(buildLinkIds(relations)).toEqual([7]);
    });

    it("rejects malformed artifact uris", () => {
        const relations = [
            link("vstfs:///Build/Build/"),
            link("vstfs:///Build/Build/abc"),
            link("vstfs:///Build/Build/12/extra"),
        ];
        expect(buildLinkIds(relations)).toEqual([]);
    });

    it("survives missing attributes and empty input", () => {
        expect(buildLinkIds([{ rel: "ArtifactLink", url: "vstfs:///Build/Build/1" }])).toEqual([]);
        expect(buildLinkIds([])).toEqual([]);
    });
});

describe("waitingDeployments", () => {
    const PROD_WAITING = { name: "Prod", result: "waitingForApproval" } as const;

    const build = { id: 2205, buildNumber: "20261008.1", project: { id: PROJECT }, definition: { id: 27, name: "Web" } };
    const stages = [runOf(build, [PROD_WAITING])];
    const prod = { projectId: PROJECT, environmentId: 22, environmentName: "prod" };
    const oldProd = { projectId: PROJECT, environmentId: 21, environmentName: "old-prod" };

    function record(id: number, finishTime: string, stageName = "Prod", definitionId = 27) {
        return { id, stageName, finishTime, definition: { id: definitionId, name: "Web" }, owner: { id: id, name: "x" } };
    }

    it("places a waiting stage where the pipeline last deployed the same stage", () => {
        expect(waitingDeployments(stages, [{ environment: prod, raw: [record(1100, "2026-10-01T10:00:00Z")] }])).toEqual([
            {
                projectId: PROJECT,
                environmentId: 22,
                recordId: 0,
                environmentName: "prod",
                stageName: "Prod",
                definitionId: 27,
                pipelineName: "Web",
                runId: 2205,
                runName: "20261008.1",
                result: "waitingForApproval",
                finishTime: "",
            },
        ]);
    });

    it("keeps what the stage waits for", () => {
        const held = [runOf(build, [{ name: "Prod", result: "waiting" }])];
        const placed = waitingDeployments(held, [{ environment: prod, raw: [record(1100, "2026-10-01T10:00:00Z")] }]);
        expect(placed.map((deployment) => deployment.result)).toEqual(["waiting"]);
    });

    it("places it only in the environment of the most recent record for the stage", () => {
        const placed = waitingDeployments(stages, [
            { environment: oldProd, raw: [record(900, "2026-07-01T10:00:00Z")] },
            { environment: prod, raw: [record(1100, "2026-10-01T10:00:00Z")] },
        ]);
        expect(placed.map((deployment) => deployment.environmentId)).toEqual([22]);
    });

    it("counts an unfinished record as most recent", () => {
        const placed = waitingDeployments(stages, [
            { environment: oldProd, raw: [record(1200, "")] },
            { environment: prod, raw: [record(1100, "2026-10-01T10:00:00Z")] },
        ]);
        expect(placed.map((deployment) => deployment.environmentId)).toEqual([21]);
    });

    it("skips environments the stage never deployed to", () => {
        const otherStage = [record(1, "2026-10-01T10:00:00Z", "Test")];
        const otherPipeline = [record(2, "2026-10-01T10:00:00Z", "Prod", 28)];
        expect(waitingDeployments(stages, [{ environment: prod, raw: otherStage }])).toEqual([]);
        expect(waitingDeployments(stages, [{ environment: prod, raw: otherPipeline }])).toEqual([]);
        expect(
            waitingDeployments(stages, [{ environment: { ...prod, projectId: OTHER_PROJECT }, raw: [record(3, "")] }])
        ).toEqual([]);
    });

    it("needs the run's pipeline", () => {
        expect(waitingDeployments([runOf({ id: 1 }, [PROD_WAITING])], [{ environment: prod, raw: [record(3, "")] }])).toEqual([]);
    });
});

describe("runOf", () => {
    it("keeps the run's pipeline", () => {
        expect(runOf({ id: 7, buildNumber: "1.0", project: { id: PROJECT }, definition: { id: 27, name: "Web" } })).toEqual({
            id: 7,
            name: "1.0",
            pipeline: { projectId: PROJECT, definitionId: 27, name: "Web" },
            waitingStages: [],
        });
    });

    it("leaves the pipeline unknown for a run the lookup did not return", () => {
        expect(runOf({ id: 7 }).pipeline).toBeUndefined();
    });
});

const COMMIT = "635a282a1f0e4b6a8c3d5e7f9a1b2c3d4e5f6a7b";

function built(id: number, definitionId = 27, commit: string | null = COMMIT, finishTime = "2026-11-03T08:45:00Z") {
    return runOf({
        id,
        buildNumber: `r${id}`,
        project: { id: PROJECT },
        definition: { id: definitionId, name: "Pimcore Deploy" },
        sourceVersion: commit ?? undefined,
        finishTime,
    });
}

describe("siblingPipelines", () => {
    const configs = new Map([[`${PROJECT}-27`, config(PROJECT, 27)]]);

    it("names the pipeline of a linked run, with the time its first linked run finished", () => {
        expect(siblingPipelines([built(2, 27, COMMIT, "2026-11-04T10:00:00Z"), built(1)], configs)).toEqual([
            { projectId: PROJECT, definitionId: 27, since: "2026-11-03T08:45:00Z" },
        ]);
    });

    it("leaves out a pipeline that is not set up, and a run that does not say its commit", () => {
        expect(siblingPipelines([built(1)], new Map([[`${PROJECT}-27`, config(PROJECT, 27, false)]]))).toEqual([]);
        expect(siblingPipelines([built(1)], new Map())).toEqual([]);
        expect(siblingPipelines([built(1, 27, null), runOf({ id: 9 })], configs)).toEqual([]);
    });
});

describe("siblingRuns", () => {
    const build = (id: number, definitionId = 27, commit = COMMIT) => ({
        id,
        buildNumber: `r${id}`,
        project: { id: PROJECT },
        definition: { id: definitionId, name: "Pimcore Deploy" },
        sourceVersion: commit,
    });

    it("takes a run of the pipeline that was built from the same commit as a linked run", () => {
        expect(siblingRuns([built(98609)], [build(98665)]).map((run) => run.id)).toEqual([98665]);
    });

    it("leaves out a run of another commit, of another pipeline, or one that is linked already", () => {
        expect(siblingRuns([built(98609)], [build(5, 27, "ccccccc"), build(6, 99), build(98609)])).toEqual([]);
    });

    it("takes a run once", () => {
        expect(siblingRuns([built(98609)], [build(98665), build(98665)])).toHaveLength(1);
    });
});

describe("mergeRuns", () => {
    it("keeps a linked run once, as found in progress with its waiting stages", () => {
        const completed = [runOf({ id: 1 }), runOf({ id: 2 })];
        const running = [runOf({ id: 2 }, [{ name: "Prod", result: "waiting" }]), runOf({ id: 3 })];

        expect(mergeRuns(completed, running).map((run) => [run.id, run.waitingStages])).toEqual([
            [1, []],
            [2, [{ name: "Prod", result: "waiting" }]],
            [3, []],
        ]);
    });
});

describe("configsOf", () => {
    const configs = configsByPipeline([
        config("work", 1),
        config("work", 2),
        config("other", 1),
        config("other", 2),
    ]);
    const workItem: WorkItem = { id: 339, projectId: "work", relations: [], configs };
    const run = (projectId: string, definitionId: number): Run =>
        runOf({ id: definitionId, project: { id: projectId }, definition: { id: definitionId } });

    it("keeps only the pipelines that built the runs, in any project", () => {
        expect(Array.from(configsOf([run("work", 1), run("other", 2)], workItem).keys()).sort()).toEqual([
            "other-2",
            "work-1",
        ]);
    });

    it("adds the work item's whole project when a run was deleted by retention", () => {
        expect(Array.from(configsOf([run("other", 2), runOf({ id: 5 })], workItem).keys()).sort()).toEqual([
            "other-2",
            "work-1",
            "work-2",
        ]);
    });
});
