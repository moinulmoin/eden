// Endpoint override, preloaded with --import by run.sh. The provider's createAwsApi pins every client
// to the real AWS endpoints: no endpoint option, and ignoreConfiguredEndpointUrls switches off the
// environment. This load hook rewrites the one client configuration literal in the built
// eve-aws-sdk.js so those same clients, with the same credentials check, timeouts and attempt count,
// send to the emulator instead. It accepts nothing but a loopback HTTPS endpoint.
import { registerHooks } from "node:module";

const endpoint = process.env.EDEN_AWS_EMULATOR_ENDPOINT;
if (endpoint === undefined || !/^https:\/\/127\.0\.0\.1:\d{1,5}$/u.test(endpoint)) {
  throw new Error("EDEN_AWS_EMULATOR_ENDPOINT must be an https://127.0.0.1:<port> URL");
}
const needle = "const clientConfig = {";
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!/\/eve-aws-sdk\.js$/u.test(url)) return result;
    const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
    if (source.split(needle).length !== 2) throw new Error(`The client configuration literal was not found once in ${url}`);
    return { ...result, source: source.replace(needle, `${needle}\n        endpoint: ${JSON.stringify(endpoint)},`) };
  },
});
