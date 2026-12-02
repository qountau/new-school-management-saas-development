import {spawn,spawnSync} from "node:child_process";
import {createServer as createHttpsServer} from "node:https";
import {request as httpRequest} from "node:http";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const externalOrigin="https://127.0.0.1:3100";
const upstreamHost="127.0.0.1";
const upstreamPort=3101;
const runtimeEnv={...process.env,NODE_ENV:"production",APP_URL:externalOrigin,HOSTNAME:upstreamHost,PORT:String(upstreamPort)};
let nextProcess;
let proxy;
let shuttingDown=false;
const tlsDir=mkdtempSync(join(tmpdir(),"shuledesk-e2e-tls-"));
const keyPath=join(tlsDir,"key.pem");
const certPath=join(tlsDir,"cert.pem");

function run(command,args){
 const result=spawnSync(command,args,{stdio:"inherit",env:runtimeEnv});
 if(result.status!==0) process.exit(result.status??1);
}

function shutdown(signal,code=0){
 if(shuttingDown)return;
 shuttingDown=true;
 proxy?.close();
 if(nextProcess?.pid){try{process.kill(-nextProcess.pid,signal);}catch{/* already stopped */}}
 rmSync(tlsDir,{recursive:true,force:true});
 setTimeout(()=>process.exit(code),100).unref();
}

for(const signal of ["SIGINT","SIGTERM"])process.on(signal,()=>shutdown(signal,signal==="SIGINT"?130:0));
process.on("exit",()=>rmSync(tlsDir,{recursive:true,force:true}));

run("npm",["run","build"]);
run("openssl",[
 "req","-x509","-newkey","rsa:2048","-sha256","-nodes","-days","1",
 "-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1",
 "-keyout",keyPath,"-out",certPath,
]);

nextProcess=spawn("npm",["run","start","--","--hostname",upstreamHost,"--port",String(upstreamPort)],{
 stdio:"inherit",env:runtimeEnv,detached:true,
});
nextProcess.on("exit",code=>{if(!shuttingDown){console.error(`Next.js exited unexpectedly (${code??"signal"})`);shutdown("SIGTERM",code??1);}});

proxy=createHttpsServer({key:readFileSync(keyPath),cert:readFileSync(certPath)},(incoming,outgoing)=>{
 const headers={...incoming.headers,host:"127.0.0.1:3100","x-forwarded-host":"127.0.0.1:3100","x-forwarded-proto":"https","x-forwarded-port":"3100"};
 const upstream=httpRequest({host:upstreamHost,port:upstreamPort,method:incoming.method,path:incoming.url,headers},response=>{
  outgoing.writeHead(response.statusCode??502,response.headers);
  response.pipe(outgoing);
 });
 upstream.on("error",()=>{if(!outgoing.headersSent)outgoing.writeHead(502,{"content-type":"text/plain"});outgoing.end("Application is starting");});
 incoming.pipe(upstream);
});
proxy.listen(3100,"127.0.0.1",()=>console.log(`Disposable HTTPS proxy listening at ${externalOrigin}; upstream http://${upstreamHost}:${upstreamPort}`));
