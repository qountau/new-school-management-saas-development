import assert from "node:assert/strict";
import net from "node:net";
import {after,before,test} from "node:test";
import {sendAuthEmail} from "../../src/lib/mail.ts";
import {startStartTlsSmtp} from "./smtp-fixture.mjs";
let smtp,previousTls;
before(async()=>{smtp=await startStartTlsSmtp();previousTls=process.env.NODE_TLS_REJECT_UNAUTHORIZED;process.env.NODE_TLS_REJECT_UNAUTHORIZED="0";Object.assign(process.env,{SMTP_HOST:"127.0.0.1",SMTP_PORT:String(smtp.port),SMTP_USER:"mailer",SMTP_PASSWORD:"test-only-password",MAIL_FROM:"ShuleDesk <noreply@example.invalid>"});});
after(async()=>{if(previousTls===undefined)delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;else process.env.NODE_TLS_REJECT_UNAUTHORIZED=previousTls;await smtp.close();});
test("SMTP transport upgrades with mandatory STARTTLS before delivering",async()=>{await sendAuthEmail({to:"recipient@example.invalid",subject:"Verify your ShuleDesk email",text:"Use this one-time link: https://example.invalid/verify/opaque-test-token",html:'<a href="https://example.invalid/verify/opaque-test-token">Verify</a>'});assert.equal(smtp.state.upgrades,1);assert.equal(smtp.messages.length,1);assert.match(smtp.messages[0],/Subject: Verify your ShuleDesk email/);assert.match(smtp.messages[0],/recipient@example.invalid/);assert.match(smtp.messages[0],/opaque-test-token/);});

test("SMTP submission rejects an untrusted TLS certificate",async()=>{process.env.NODE_TLS_REJECT_UNAUTHORIZED="1";try{await assert.rejects(sendAuthEmail({to:"recipient@example.invalid",subject:"Must fail",text:"Untrusted certificate",html:"<p>Untrusted certificate</p>"}),/certificate|self-signed/i);}finally{process.env.NODE_TLS_REJECT_UNAUTHORIZED="0";}});

test("SMTP submission refuses a server that cannot negotiate STARTTLS",async()=>{const plain=net.createServer(socket=>{socket.setEncoding("utf8");socket.write("220 plain.test ESMTP\r\n");socket.on("data",chunk=>{const command=chunk.toUpperCase();if(command.includes("EHLO"))socket.write("250 plain.test\r\n");else if(command.includes("STARTTLS")){socket.write("454 TLS unavailable\r\n");socket.end();}});});await new Promise((resolve,reject)=>{plain.once("error",reject);plain.listen(0,"127.0.0.1",resolve);});const tlsPort=process.env.SMTP_PORT;process.env.SMTP_PORT=String(plain.address().port);try{await assert.rejects(sendAuthEmail({to:"recipient@example.invalid",subject:"Must fail",text:"No plaintext",html:"<p>No plaintext</p>"}),/STARTTLS|secure|certificate/i);}finally{process.env.SMTP_PORT=tlsPort;await new Promise(resolve=>plain.close(resolve));}});
