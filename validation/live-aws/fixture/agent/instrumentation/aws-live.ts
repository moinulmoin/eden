import { defineInstrumentation } from "eve/instrumentation";

type TaskMetadata = {
  TaskARN?: string;
  Containers?: { Name: string; DockerId: string }[];
};
type TaskStats = Record<string, { memory_stats?: { usage?: number } }>;

let timer: NodeJS.Timeout | undefined;

export default defineInstrumentation({
  tracePolicy: () => false,
  setup() {
    const uri = process.env.ECS_CONTAINER_METADATA_URI_V4;
    if (!uri || !/^http:\/\/169\.254\.170\.2\/v4\/[\w-]+$/u.test(uri)) return;

    let identity: { arn: string; dockerIds: string[] } | undefined;
    let sampling = false;
    async function json(path: string) {
      const response = await fetch(uri + path, { signal: AbortSignal.timeout(900), redirect: "error" });
      if (!response.ok) throw new Error("Task metadata was unavailable.");
      return response.json();
    }

    async function sample() {
      if (sampling) return;
      sampling = true;
      try {
        if (!identity) {
          const task = await json("/task") as TaskMetadata;
          const containers = task.Containers ?? [];
          const eve = containers.find(({ Name }) => Name === "eve");
          const supervisor = containers.find(({ Name }) => Name === "aws-fargate-supervisor");
          if (!task.TaskARN || !/^arn:aws:ecs:[a-z0-9-]+:\d{12}:task\/[\w-]+\/[0-9a-f]{32}$/u.test(task.TaskARN) ||
            containers.length !== 2 || !eve?.DockerId || !supervisor?.DockerId || eve.DockerId === supervisor.DockerId) return;
          identity = { arn: task.TaskARN, dockerIds: [eve.DockerId, supervisor.DockerId] };
        }
        const stats = await json("/task/stats") as TaskStats;
        const usage = identity.dockerIds.map((id) => stats[id]?.memory_stats?.usage ?? 0);
        if (usage.every((bytes) => Number.isSafeInteger(bytes) && bytes > 0)) {
          console.log("EDEN_AWS_LIVE_SAMPLE " + JSON.stringify([identity.arn, Date.now(), ...usage]));
        }
      } catch {
        return;
      } finally {
        sampling = false;
      }
    }
    void sample();
    timer = setInterval(() => void sample(), 1000);
    timer.unref();
  },
  shutdown() {
    clearInterval(timer);
  },
});
