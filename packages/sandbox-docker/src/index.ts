import { defineSandboxProvider, SandboxSessionGoneError } from "eve/sandbox/provider";
import type { SandboxEnvironment, SandboxSession } from "eve/sandbox";
import { isGone, sandboxError } from "./errors.js";
import { prepareTemplate, PROVIDER, type Egress } from "./record-seeds.js";
import { connection, rpc, sessionId, state } from "./rpc.js";

type Options = { readonly egress?: Egress };

const provider = defineSandboxProvider({
  name: PROVIDER,
  stateProtocolVersion: 1,
  environment({ egress = "none" }: Options) {
    return {
      prepare: (ctx) => prepareTemplate(ctx, egress),
      async start(ctx, options, template) {
        if (options !== undefined || template === null || template.provider !== PROVIDER || template.version !== 1 ||
          template.egress !== egress) throw sandboxError("POLICY");
        const session = sessionId(ctx);
        const recorded = state((await rpc("start", { session, template })).state);
        return { state: recorded, connection: connection(session, recorded) };
      },
      async resume(ctx, template, previous) {
        if (template === null || template.provider !== PROVIDER || template.version !== 1 || template.egress !== egress) {
          throw sandboxError("POLICY");
        }
        const session = sessionId(ctx);
        const recorded = state(previous);
        try {
          const resumed = state((await rpc("resume", { session, state: recorded })).state);
          if (resumed.handle !== recorded.handle) throw sandboxError("INDETERMINATE");
          return connection(session, recorded);
        } catch (error: unknown) {
          if (isGone(error)) throw new SandboxSessionGoneError("Docker Linux sandbox workspace is gone. Start a new Eve session.");
          throw error;
        }
      },
      async onSessionIdle(ctx, recorded, { signal }) {
        await rpc("idle", { session: sessionId(ctx), state: recorded === null ? null : state(recorded) }, signal);
      },
      async onSessionEnd(ctx, recorded, { signal }) {
        await rpc("end", { session: sessionId(ctx), state: recorded === null ? null : state(recorded) }, signal);
      },
    };
  },
});

export const EdenDockerSandbox = {
  name: PROVIDER,
  environment(options: Options = {}): SandboxEnvironment<undefined, SandboxSession> {
    if (options === null || typeof options !== "object" ||
      (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null) ||
      Reflect.ownKeys(options).some((key) => key !== "egress")) throw sandboxError("POLICY");
    const property = Object.getOwnPropertyDescriptor(options, "egress");
    const egress: unknown = property?.value;
    if (property !== undefined && egress !== "none" && egress !== "registries" && egress !== "public") {
      throw sandboxError("POLICY");
    }
    return provider.environment({ egress: egress === "registries" || egress === "public" ? egress : "none" });
  },
};
