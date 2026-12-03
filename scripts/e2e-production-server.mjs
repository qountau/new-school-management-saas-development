import {spawn,spawnSync} from "node:child_process";
import {createServer as createHttpsServer} from "node:https";
import {request as httpRequest} from "node:http";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createS3TestServer} from "../tests/storage/s3-test-server.mjs";

const externalOrigin="https://127.0.0.1:3100";
const upstreamHost="127.0.0.1";
const upstreamPort=3101;
const runtimeEnv={...process.env,NODE_ENV:"production",APP_URL:externalOrigin,HOSTNAME:upstreamHost,PORT:String(upstreamPort)};
let nextProcess;
let proxy;
const s3=createS3TestServer({port:4569,bucket:"test-bucket"});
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
 void s3.close();
 if(nextProcess?.pid){try{nextProcess.kill(signal);}catch{/* already stopped */}}
 rmSync(tlsDir,{recursive:true,force:true});
 setTimeout(()=>process.exit(code),100);
}

for(const signal of ["SIGINT","SIGTERM"])process.on(signal,()=>shutdown(signal,signal==="SIGINT"?130:0));
process.on("exit",()=>rmSync(tlsDir,{recursive:true,force:true}));

run("npm",["run","build"]);
run("openssl",[
 "req","-x509","-newkey","rsa:2048","-sha256","-nodes","-days","1",
 "-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1",
 "-keyout",keyPath,"-out",certPath,
]);
Object.assign(runtimeEnv,{
 NODE_EXTRA_CA_CERTS:certPath,
 R2_ENDPOINT:externalOrigin,
 R2_BUCKET:"test-bucket",
 R2_ACCESS_KEY_ID:"S3RVER",
 R2_SECRET_ACCESS_KEY:"S3RVER",
});
await s3.run();

nextProcess=spawn("npm",["run","start","--","--hostname",upstreamHost,"--port",String(upstreamPort)],{
 stdio:"inherit",env:runtimeEnv,
});
nextProcess.on("exit",code=>{if(!shuttingDown){console.error(`Next.js exited unexpectedly (${code??"signal"})`);shutdown("SIGTERM",code??1);}});

proxy=createHttpsServer({key:readFileSync(keyPath),cert:readFileSync(certPath)},(incoming,outgoing)=>{
 const storageRequest=incoming.url?.startsWith("/test-bucket/")??false;
 const targetPort=storageRequest?4569:upstreamPort;
 const headers=storageRequest?{...incoming.headers,host:"127.0.0.1:3100"}:{...incoming.headers,host:"127.0.0.1:3100","x-forwarded-host":"127.0.0.1:3100","x-forwarded-proto":"https","x-forwarded-port":"3100"};
 const upstream=httpRequest({host:upstreamHost,port:targetPort,method:incoming.method,path:incoming.url,headers},response=>{
  outgoing.writeHead(response.statusCode??502,response.headers);
  response.pipe(outgoing);
 });
 upstream.on("error",()=>{if(!outgoing.headersSent)outgoing.writeHead(502,{"content-type":"text/plain"});outgoing.end("Application is starting");});
 incoming.pipe(upstream);
});
proxy.listen(3100,"127.0.0.1",()=>console.log(`Disposable HTTPS proxy listening at ${externalOrigin}; upstream http://${upstreamHost}:${upstreamPort}`));
