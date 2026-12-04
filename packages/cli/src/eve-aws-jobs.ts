import { type AwsData, type AwsRead, ownership, rows } from "./eve-aws-api.js";
import { awsResourceNames } from "./eve-aws-contract.js";
import { readAwsJobTasks } from "./eve-aws-ecs.js";
import type { AwsKnownRelease } from "./eve-aws-inspect.js";
import { proveAwsTask } from "./eve-aws-serving.js";
import { awsArn } from "./eve-aws-stack.js";
import type { AwsStackInput } from "./eve-aws-template.js";

export const AWS_JOB_OBSERVATION_MS = 6 * 60_000;

export async function readAwsJobExit(
  read: AwsRead, input: AwsStackInput, cluster: string, candidate: AwsKnownRelease, role: "connectivity" | "migration",
  definition: string, token: string, reply: AwsData | undefined,
) {
  const prefix = awsArn(input.config, "ecs", `task/${awsResourceNames(input.identity).cluster}/`);
  const exactArn = (value: unknown): string => {
    if (typeof value !== "string" || !value.startsWith(prefix) || !/^[a-f0-9]{32}$/u.test(value.slice(prefix.length))) {
      ownership("ECS did not return an exact task ARN in the recorded cluster.");
    }
    return value;
  };
  const list = async (filter: Readonly<AwsData>) => {
    const arns = new Set<string>();
    const tokens = new Set<string>();
    let nextToken: string | undefined;
    for (let page = 0; page < 100; page++) {
      const result = await read("ListTasks", { cluster, ...filter, ...(nextToken === undefined ? {} : { nextToken }) });
      if (!Array.isArray(result.taskArns)) ownership("ECS did not return the complete job task inventory.");
      for (const arn of result.taskArns as unknown[]) {
        const exact = exactArn(arn);
        if (arns.has(exact)) ownership("The ECS job task inventory repeated an identity.");
        arns.add(exact);
      }
      if (result.nextToken === undefined || result.nextToken === "") return [...arns];
      if (typeof result.nextToken !== "string" || result.nextToken.length > 16_384 || tokens.has(result.nextToken)) {
        ownership("ECS returned an invalid or repeated job continuation token.");
      }
      nextToken = result.nextToken;
      tokens.add(nextToken);
    }
    return ownership("ECS exceeded the bounded job task inventory.");
  };
  const acknowledged = rows(reply?.tasks, true);
  if (acknowledged.length > 1 || (acknowledged.length !== 0 && rows(reply?.failures, true).length !== 0)) {
    ownership("ECS acknowledged an ambiguous job instead of exactly one task.");
  }
  const [acknowledgedTask] = acknowledged;
  const acknowledgedArn = acknowledgedTask === undefined ? undefined : exactArn(acknowledgedTask.taskArn);
  const [started, stopped] = await Promise.all([list({ startedBy: token }), list({ desiredStatus: "STOPPED" })]);
  const required = new Set([...started, ...(acknowledgedArn === undefined ? [] : [acknowledgedArn])]);
  const stoppedOnly = new Set(stopped.filter((arn) => !required.has(arn)));
  const tasks = await readAwsJobTasks(read, cluster, [...required, ...stoppedOnly], stoppedOnly);
  if (tasks === undefined) return undefined;
  if (tasks.some((task) => started.includes(exactArn(task.taskArn)) && task.startedBy !== token)) {
    ownership("ECS returned a wrong task in the exact startedBy inventory.");
  }
  const matching = tasks.filter((task) => task.startedBy === token);
  if (matching.length > 1 || (matching.length !== 0 && acknowledgedArn !== undefined && matching[0]?.taskArn !== acknowledgedArn)) {
    ownership("More than one native ECS task matches the exact recorded job request.");
  }
  const [task] = matching;
  if (task === undefined) return undefined;
  const proved = proveAwsTask(input, task, cluster, {
    definition, imageDigest: candidate.imageDigest, release: candidate.generationId, role, token,
  });
  return proved.status === "STOPPED" && proved.exitCode !== undefined ? { ...proved, exitCode: proved.exitCode } : undefined;
}
