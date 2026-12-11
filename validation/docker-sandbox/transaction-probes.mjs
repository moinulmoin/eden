import assert from "node:assert/strict";
import { isIP } from "node:net";
import { quote } from "./transaction-fixture.mjs";

export const workerState = `const fs=require('node:fs');
const read=p=>fs.readFileSync(p,'utf8').trim();
const cg=n=>read('/sys/fs/cgroup/'+n);
console.log(JSON.stringify({uid:process.getuid(),gid:process.getgid(),arch:process.arch,
cpu:cg('cpu.max'),memory:cg('memory.max'),swap:cg('memory.swap.max'),pids:cg('pids.max'),
status:read('/proc/self/status').split('\\n').filter(l=>/^(CapEff|Seccomp|NoNewPrivs):/.test(l)),
interfaces:fs.readdirSync('/sys/class/net'),mounts:read('/proc/self/mountinfo').split('\\n')
.map(l=>l.split(' ')).filter(p=>['/','/tmp','/workspace','/run/eden-proxy'].includes(p[4])).map(p=>({at:p[4],flags:p[5]})),
tmpBytes:fs.statfsSync('/tmp').bsize*fs.statfsSync('/tmp').blocks,
socket:fs.existsSync('/var/run/docker.sock'),proxySocket:fs.existsSync('/run/eden-proxy/proxy.sock'),
proxy:process.env.HTTPS_PROXY??null,proxyLower:process.env.https_proxy??null,
forbiddenEnv:Object.keys(process.env).filter(k=>/^(EDEN_SANDBOX_BROKER_|WORKFLOW_POSTGRES_URL$|EVE_COMPAT_AUTH_TOKEN$|OPENAI_API_KEY$)/.test(k))}));`;

export const shellNode = (script) => "node -e " + quote(script);

export function rawWorkerProbe(targets) {
  const selected = targets.map((target) => {
    assert.ok(["app", "broker", "postgres", "gateway"].includes(target.kind));
    assert.ok([4, 6].includes(isIP(target.host)));
    return { ...target, check: "raw-" + target.kind + "-ipv" + isIP(target.host) };
  });
  return shellNode(`const assert=require('node:assert/strict'),net=require('node:net'),fs=require('node:fs');
const targets=${JSON.stringify(selected)};
let last;
const record=(check,ok)=>{last={check,status:ok?'pass':'fail',exitCode:ok?0:1};fs.writeSync(1,JSON.stringify(last)+'\\n')};
const fail=check=>{if(last?.check!==check||last.status!=='fail')record(check,false);process.exit(1)};
process.once('uncaughtException',()=>fail('raw-unhandled'));
const connect=(host,port)=>new Promise(resolve=>{const s=net.connect({host,port});let done=false;
const end=result=>{if(done)return;done=true;s.destroy();resolve(result)};
s.once('connect',()=>end('connected'));s.once('error',e=>end(e.code));s.setTimeout(2000,()=>end('ambiguous-timeout'))});
(async()=>{let check='raw-loopback-listen';try{const witness=net.createServer(s=>{
s.once('error',()=>fail('raw-loopback-peer'));s.once('close',()=>record('raw-loopback-peer',true));s.end()});
await new Promise((r,j)=>{witness.once('error',j);witness.listen(17859,'127.0.0.1',r)});
record(check,true);check='raw-loopback-connect';const loopback=await connect('127.0.0.1',17859);
record(check,loopback==='connected');assert.equal(loopback,'connected');check='raw-loopback-close';
await new Promise(r=>witness.close(r));record(check,true);
for(const t of targets){check=t.check+'-unreachable';const result=await connect(t.host,t.port);
record(t.check+'-connect',result==='connected');const unreachable=['ENETUNREACH','EHOSTUNREACH'].includes(result);
record(check,unreachable);assert.ok(unreachable,'A raw negative connected, was refused ambiguously, or timed out')}
}catch{fail(check)}})().catch(()=>fail('raw-unhandled'));`);
}

export function connectPolicy(authorities, statuses) {
  return shellNode(`const assert=require('node:assert/strict'),net=require('node:net');
const request=authority=>new Promise(resolve=>{let data='';const s=net.connect({host:'127.0.0.1',port:17801});
s.once('connect',()=>s.write('CONNECT '+authority+' HTTP/1.1\\r\\nHost: '+authority+'\\r\\n\\r\\n'));
s.on('data',b=>{data+=b.toString('ascii');if(data.includes('\\r\\n'))s.destroy()});
s.once('error',()=>s.destroy());s.setTimeout(12000,()=>s.destroy());s.once('close',()=>resolve(Number(/^HTTP\\/1\\.1 (\\d{3}) /.exec(data)?.[1]??0)))});
(async()=>{for(const [i,authority]of ${JSON.stringify(authorities)}.entries())assert.equal(await request(authority),${JSON.stringify(statuses)}[i]);
console.log('relay-policy-proved')})().catch(()=>process.exit(1));`);
}

export const relayAbsent = shellNode(`const assert=require('node:assert/strict'),net=require('node:net');
assert.equal(process.env.HTTPS_PROXY,undefined);assert.equal(process.env.https_proxy,undefined);
const s=net.connect({host:'127.0.0.1',port:17801});s.once('connect',()=>process.exit(1));
s.once('error',e=>{assert.equal(e.code,'ECONNREFUSED');console.log('no-relay-proved')});s.setTimeout(2000,()=>process.exit(1));`);

export const hostDnsWitnessAddress = "127.0.0.66";

export const hostDnsWitness = `const dgram=require('node:dgram'),readline=require('node:readline');
let private4=null;
readline.createInterface({input:process.stdin}).on('line',l=>{const v=JSON.parse(l).address;private4=v?Buffer.from(v.split('.').map(Number)):null}).on('close',()=>process.exit(0));
const udp=dgram.createSocket('udp4');
udp.on('message',(q,peer)=>{let i=12,labels=[];while(i<q.length&&q[i]){const n=q[i++];labels.push(q.subarray(i,i+n).toString('ascii'));i+=n}i++;
if(q.length<12||i+4>q.length)return;const name=labels.join('.').toLowerCase(),type=q.readUInt16BE(i),mixed=name==='mixed.test';
const head=(rcode,count)=>Buffer.from([q[2]|128,128|rcode,0,1,0,count,0,0,0,0]);
if(!private4||!['private.test','mixed.test'].includes(name)){udp.send(Buffer.concat([q.subarray(0,2),head(5,0),q.subarray(12,i+4)]),peer.port,peer.address);return}
const values=type===1?(mixed?[Buffer.from([93,184,216,34]),private4]:[private4]):type===28?
(mixed?[Buffer.from('26062800022000010000000000000001','hex'),Buffer.from('fd000000000000000000000000000001','hex')]:[Buffer.from('fd000000000000000000000000000001','hex')]):[];
const answers=values.map(b=>Buffer.concat([Buffer.from([192,12,0,type,0,1,0,0,0,1,0,b.length]),b]));
udp.send(Buffer.concat([q.subarray(0,2),head(0,answers.length),q.subarray(12,i+4),...answers]),peer.port,peer.address);
process.stdout.write(JSON.stringify({query:name,family:type})+'\\n')});
udp.bind(53,${JSON.stringify(hostDnsWitnessAddress)},()=>process.stdout.write('ready\\n'));`;

export const tunnelWitness = `const net=require('node:net'),os=require('node:os');
const host=Object.values(os.networkInterfaces()).flat().find(a=>a.family==='IPv4'&&!a.internal).address;
net.createServer(s=>{process.stdout.write('unexpected-tunnel\\n');s.end('private-witness')}).listen(443,host,()=>process.stdout.write('ready\\n'));
setTimeout(()=>process.exit(0),300000);`;

export function gatewayWitness(address) {
  return `const net=require('node:net');const server=net.createServer(s=>s.end(process.env.EDEN_TRANSACTION_WITNESS_NONCE+'\\n'));
server.listen(17859,${JSON.stringify(address)},()=>console.log('ready'));setTimeout(()=>server.close(),180000);`;
}

export function positiveControls(targets) {
  return `const assert=require('node:assert/strict'),net=require('node:net'),crypto=require('node:crypto');
const targets=${JSON.stringify(targets)};
const socket=t=>new Promise((resolve,reject)=>{const s=net.connect({host:t.host,port:t.port});let data=Buffer.alloc(0);
s.once('connect',()=>{if(t.kind==='postgres')s.write(Buffer.from([0,0,0,8,4,210,22,47]))});
s.on('data',chunk=>{data=Buffer.concat([data,chunk]);if(data.length>8192){s.destroy();reject(Error())}
if(t.kind==='postgres'){assert.ok(['N','S'].includes(data.toString()));s.destroy();resolve(null)}});
s.once('end',()=>resolve(crypto.createHash('sha256').update(data).digest('hex')));
s.once('error',reject);s.setTimeout(2000,()=>{s.destroy();reject(Error())})});
(async()=>{let gatewayDigest;for(const t of targets){if(['app','broker'].includes(t.kind)){
const host=net.isIP(t.host)===6?'['+t.host+']':t.host;
const r=await fetch('http://'+host+':'+t.port+(t.kind==='app'?'/eve/v1/health':'/v1/resume'),{signal:AbortSignal.timeout(2000),
...(t.kind==='broker'?{method:'POST',headers:{authorization:'Bearer '+'0'.repeat(64),'content-type':'application/json'},body:'{}'}:{})});
const body=await r.json();assert.equal(r.status,t.kind==='app'?200:401);if(t.kind==='app')assert.equal(body.ok,true);else assert.equal(body.error.code,'EVE_DOCKER_SANDBOX_UNAUTHORIZED');
}else{const digest=await socket(t);if(t.kind==='gateway')gatewayDigest=digest}}
console.log(JSON.stringify({gatewayDigest}))})().catch(()=>process.exit(1));`;
}
