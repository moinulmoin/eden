// Kept apart from the World so the Cloudflare runtime package can bundle this client alone.
import { decode, encode } from 'cbor-x';

export async function callDeploymentControlRpc(options: {origin:string;token:string;operation:'deployments.drainState'|'deployments.retire';args:unknown[];signal?:AbortSignal}): Promise<unknown> {
  const response = await fetch(new URL('/__eden/world/rpc',options.origin),{
    method:'POST',
    headers:{'content-type':'application/cbor',authorization:`Bearer ${options.token}`},
    body:new Uint8Array(encode({op:options.operation,args:options.args})),
    ...(options.signal === undefined ? {} : {signal:options.signal}),
  });
  if (!response.ok) throw Object.assign(new Error(`Eden deployment control RPC ${options.operation} failed: HTTP ${response.status}`),{status:response.status});
  const envelope = decode(new Uint8Array(await response.arrayBuffer())) as {ok:boolean;result?:unknown;error?:{message?:string}};
  if (!envelope.ok) throw new Error(envelope.error?.message ?? `Eden deployment control RPC ${options.operation} failed`);
  return envelope.result;
}
