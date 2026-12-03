import { serve } from "./broker.mjs";

const prefix = process.env.EDEN_SANDBOX_PROOF_PREFIX;
if (!/^eden-sbx-EDEN-59-[0-9a-f]{12}-$/u.test(prefix ?? "")) throw new Error("Missing isolated proof prefix");
await serve(JSON.parse(process.env.EDEN_SANDBOX_BROKER_CONFIG), process.env.EDEN_SANDBOX_BROKER_TOKEN, { prefix });
