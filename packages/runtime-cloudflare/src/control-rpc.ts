// The build replaces the emitted file with a self-contained bundle, because the World package is not installed with the CLI.
import { callDeploymentControlRpc as send } from "@moinulmoin/eden-world-cloudflare/core/control-rpc";
import type { callDeploymentControlRpc as PublicClient } from "./eve-host.js";

export const callDeploymentControlRpc: typeof PublicClient = send;
