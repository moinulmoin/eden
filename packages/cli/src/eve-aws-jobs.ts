import { ownership, rows, stringPages, type AwsData, type AwsRead } from "./eve-aws-api.js";
import { awsResourceNames } from "./eve-aws-contract.js";
import type { AwsKnownRelease } from "./eve-aws-inspect.js";
import { readAwsTasksExact } from "./eve-aws-live.js";
import { proveAwsTask } from "./eve-aws-serving.js";
import { awsArn } from "./eve-aws-stack.js";
import type { AwsStackInput } from "./eve-aws-template.js";

export const AWS_JOB_OBSERVATION_MS = 6 * 60_000;

// The one-shot job's outcome: the task RunTask started under this exact client token, STOPPED with its container's
// exit code. ECS RunTask is idempotent by client token for a day, so the token names at most one task.
export async function readAwsJobExit(
  read: AwsRead, input: AwsStackInput, cluster: string, candidate: AwsKnownRelease, role: "migration",
  definition: string, token: string, reply: AwsData | undefined,
) {
  const prefix = awsArn(input.config, "ecs", `task/${awsResourceNames(input.identity).cluster}/`);
  const exactArn = (value: unknown): string => {
    if (typeof value !== "string" || !value.startsWith(prefix) || !/^[a-f0-9]{32}$/u.test(value.slice(prefix.length))) {
      ownership("ECS did not return an exact task ARN in the recorded cluster.");
    }
    return value;
  };
  const acknowledged = rows(reply?.tasks, true);
  if (acknowledged.length > 1 || (acknowledged.length !== 0 && rows(reply?.failures, true).length !== 0)) {
    ownership("ECS acknowledged an ambiguous job instead of exactly one task.");
  }
  const [acknowledgedTask] = acknowledged;
  const acknowledgedArn = acknowledgedTask === undefined ? undefined : exactArn(acknowledgedTask.taskArn);
  // A one-shot job's desired status is STOPPED from the start: the stopped inventory is what finds it, the
  // startedBy inventory only corroborates. A stopped task the inventory lists but DescribeTasks cannot return is
  // not yet settled, so the observation loop polls again instead of concluding anything.
  const [started, stopped] = await Promise.all([
    stringPages(read, "ListTasks", { cluster, startedBy: token }, "taskArns", "nextToken"),
    stringPages(read, "ListTasks", { cluster, desiredStatus: "STOPPED" }, "taskArns", "nextToken"),
  ]);
  for (const arn of [...started, ...stopped]) exactArn(arn);
  const required = new Set([...started, ...(acknowledgedArn === undefined ? [] : [acknowledgedArn])]);
  const stoppedOnly = stopped.filter((arn) => !required.has(arn));
  const arns = [...new Set([...required, ...stoppedOnly])];
  if (arns.length === 0) return undefined;
  const { tasks, expired } = await readAwsTasksExact(read, cluster, arns, new Set(arns));
  if (expired.some((arn) => !stoppedOnly.includes(arn))) ownership("ECS did not return an exact recorded task.");
  if (expired.length !== 0) return undefined;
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
