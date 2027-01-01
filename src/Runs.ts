import { PipelineConfig, deploymentsShown } from "./Contracts";
import { WorkItemRelation, pipelineKey, projectIdOf } from "./Deployments";

/**
 * A work item's runs: the pipeline runs that include it.
 *
 * Completed runs are its Integrated in build links. Azure DevOps adds a link only when a run
 * completes, so runs in progress are found through the repositories of the work item's commit and
 * pull request links, and kept when Azure DevOps lists the work item on the run (the list the link is
 * made from).
 *
 * Pure functions here; requests in RunService.
 */

/** The open work item, with what finding its runs needs. */
export interface WorkItem {
    id: number;
    projectId: string;
    relations: WorkItemRelation[];
    /** Every project's Boards Integration settings, keyed `<projectId>-<definitionId>`. */
    configs: Map<string, PipelineConfig>;
}

interface Pipeline {
    projectId: string;
    definitionId: number;
    name: string;
}

/** A stage held by its approvals and checks. It has no deployment record yet. */
export interface WaitingStage {
    name: string;
    result: "waitingForApproval" | "waiting";
}

export interface Run {
    id: number;
    name: string;
    /** Unknown when the run was deleted by retention: only its build link is left. */
    pipeline?: Pipeline;
    waitingStages: WaitingStage[];
    /** The commit the run was built from, and when it finished. */
    commit?: string;
    finishTime?: string;
}

/** A run as the builds API returns it, with the fields used here. */
export interface Build {
    id: number;
    buildNumber?: string;
    project?: { id: string };
    definition?: { id: number; name?: string };
    sourceVersion?: string;
    finishTime?: string;
}

/** An Azure Repos Git repository. */
export interface Repository {
    projectId: string;
    repositoryId: string;
}

export interface TimelineRecord {
    id: string;
    parentId?: string | null;
    type?: string;
    name?: string;
    identifier?: string | null;
    state?: string;
}

const BUILD_LINK = /^vstfs:\/\/\/Build\/Build\/(\d+)$/i;
const BUILD_LINK_NAME = "Integrated in build";
/** `vstfs:///Git/Commit/{project}%2F{repository}%2F{sha}`, and the same for PullRequestId. */
const CODE_LINK = /^vstfs:\/\/\/Git\/(?:Commit|PullRequestId)\/(.+)$/i;

/** The run ids of the work item's Integrated in build links. */
export function buildLinkIds(relations: WorkItemRelation[]): number[] {
    const runIds = new Set<number>();
    for (const relation of relations || []) {
        if (!relation || relation.rel !== "ArtifactLink" || !relation.attributes) {
            continue;
        }
        const match = relation.attributes.name === BUILD_LINK_NAME && BUILD_LINK.exec(relation.url || "");
        if (match) {
            runIds.add(Number(match[1]));
        }
    }
    return Array.from(runIds);
}

/** The repositories of the work item's commit and pull request links, once each. */
export function repositoriesFromRelations(relations: WorkItemRelation[]): Repository[] {
    const repositories = new Map<string, Repository>();
    for (const relation of relations || []) {
        const match = relation && relation.rel === "ArtifactLink" && CODE_LINK.exec(relation.url || "");
        if (!match) {
            continue;
        }
        const [projectId, repositoryId] = decodeURIComponent(match[1]).split("/");
        if (projectId && repositoryId) {
            repositories.set(repositoryId.toLowerCase(), { projectId, repositoryId });
        }
    }
    return Array.from(repositories.values());
}

/**
 * The definition ids of a project's pipelines whose runs in progress are shown: Boards Integration
 * enabled, and not set to show completed runs only.
 */
export function inProgressDefinitions(configs: Map<string, PipelineConfig>, projectId: string): number[] {
    const definitionIds: number[] = [];
    configs.forEach((config) => {
        if (
            config &&
            config.enabled &&
            deploymentsShown(config) !== "completedRuns" &&
            projectIdOf(config) === projectId
        ) {
            definitionIds.push(config.definitionId);
        }
    });
    return definitionIds;
}

/** Whether the run's pipeline shows all deployments, so its waiting stages are read. */
export function showsAllDeployments(build: Build, configs: Map<string, PipelineConfig>): boolean {
    const { project, definition } = build;
    const config = project && definition ? configs.get(pipelineKey(project.id, definition.id)) : undefined;
    return !!config && deploymentsShown(config) === "all";
}

/** Whether a run's work items, as `builds/{id}/workitems` lists them, include the work item. */
export function includesWorkItem(workItems: { id?: string | number }[] | undefined, workItemId: number): boolean {
    return (workItems || []).some((workItem) => !!workItem && Number(workItem.id) === workItemId);
}

export function runOf(build: Build, waitingStages: WaitingStage[] = []): Run {
    const { project, definition } = build;
    return {
        id: build.id,
        name: build.buildNumber || "",
        pipeline:
            project && project.id && definition
                ? { projectId: project.id, definitionId: definition.id, name: definition.name || "" }
                : undefined,
        waitingStages,
        commit: build.sourceVersion,
        finishTime: build.finishTime,
    };
}

/**
 * Azure DevOps links the work items of the commits since a pipeline's last successful run. A run of the
 * same commit built again, for the next environment for example, gets no work items and no link, but
 * it carries the work item's change all the same. These are the pipelines to look for such runs in:
 * the linked runs' pipelines that are set up, with the time of their first linked run, since later
 * runs of the commit are the only ones that matter.
 */
export function siblingPipelines(
    linked: Run[],
    configs: Map<string, PipelineConfig>
): { projectId: string; definitionId: number; since: string }[] {
    const pipelines = new Map<string, { projectId: string; definitionId: number; since: string }>();
    linked.forEach(({ pipeline, commit, finishTime }) => {
        if (!pipeline || !commit || !finishTime) {
            return;
        }
        const key = pipelineKey(pipeline.projectId, pipeline.definitionId);
        const config = configs.get(key);
        const known = pipelines.get(key);
        if (config && config.enabled && (!known || finishTime < known.since)) {
            pipelines.set(key, { projectId: pipeline.projectId, definitionId: pipeline.definitionId, since: finishTime });
        }
    });
    return Array.from(pipelines.values());
}

/** The runs of the linked runs' pipelines that were built from the same commit and are not linked. */
export function siblingRuns(linked: Run[], builds: Build[]): Run[] {
    const same = new Set(linked.map((run) => run.pipeline && run.commit && `${run.pipeline.definitionId}/${run.commit}`));
    const known = new Set(linked.map((run) => run.id));
    const found = new Map<number, Run>();

    builds.forEach((build) => {
        if (build.definition && build.sourceVersion && !known.has(build.id) && same.has(`${build.definition.id}/${build.sourceVersion}`)) {
            found.set(build.id, runOf(build));
        }
    });
    return Array.from(found.values());
}

/**
 * A linked run is in progress again when a stage is rerun, so it can be found both ways. The run in
 * progress is kept: it carries the waiting stages.
 */
export function mergeRuns(completed: Run[], running: Run[]): Run[] {
    const runs = new Map<number, Run>();
    completed.concat(running).forEach((run) => runs.set(run.id, run));
    return Array.from(runs.values());
}

/**
 * The settings of the pipelines that built the runs: only their environments are read. A run deleted
 * by retention has no known pipeline, but its deployment records survive, so then every pipeline of
 * the work item's project is read too.
 */
export function configsOf(runs: Run[], workItem: WorkItem): Map<string, PipelineConfig> {
    const pipelines = new Set<string>();
    runs.forEach((run) => run.pipeline && pipelines.add(pipelineKey(run.pipeline.projectId, run.pipeline.definitionId)));
    const wholeProject = runs.some((run) => !run.pipeline) ? workItem.projectId : undefined;

    const configs = new Map<string, PipelineConfig>();
    workItem.configs.forEach((config, key) => {
        if (pipelines.has(key) || projectIdOf(config) === wholeProject) {
            configs.set(key, config);
        }
    });
    return configs;
}

/**
 * The stages of a run that wait for approvals and checks: a stage whose checkpoint, or any check in it,
 * is in progress. An approval in progress is named as such; every other check is "waiting". Named by the
 * stage identifier, as deployment records name it.
 */
export function waitingStages(timeline: TimelineRecord[] | undefined): WaitingStage[] {
    const records = new Map<string, TimelineRecord>();
    for (const record of timeline || []) {
        if (record && record.id) {
            records.set(record.id, record);
        }
    }

    const stages = new Map<string, WaitingStage>();
    records.forEach((record) => {
        const isCheck = record.type === "Checkpoint" || (record.type || "").startsWith("Checkpoint.");
        if (!isCheck || record.state !== "inProgress") {
            return;
        }
        const stage = stageOf(record, records);
        const name = stage && (stage.identifier || stage.name);
        if (name && record.type === "Checkpoint.Approval") {
            stages.set(name, { name, result: "waitingForApproval" });
        } else if (name && !stages.has(name)) {
            stages.set(name, { name, result: "waiting" });
        }
    });
    return Array.from(stages.values());
}

function stageOf(record: TimelineRecord, records: Map<string, TimelineRecord>): TimelineRecord | undefined {
    const visited = new Set<string>();
    let current: TimelineRecord | undefined = record;
    while (current && !visited.has(current.id)) {
        if (current.type === "Stage") {
            return current;
        }
        visited.add(current.id);
        current = current.parentId ? records.get(current.parentId) : undefined;
    }
    return undefined;
}

/** Maps the items with at most `limit` calls in flight, keeping their order. */
export async function mapLimited<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await map(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}
