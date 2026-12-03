import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import net from "node:net";
import {tmpdir} from "node:os";
import path from "node:path";
import tls from "node:tls";

export async function startStartTlsSmtp(){
 const dir=mkdtempSync(path.join(tmpdir(),"shuledesk-smtp-")),key=path.join(dir,"key.pem"),cert=path.join(dir,"cert.pem");
 execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",cert,"-days","1","-subj","/CN=127.0.0.1"],{stdio:"ignore"});
 const context=tls.createSecureContext({key:readFileSync(key),cert:readFileSync(cert)}),messages=[],state={upgrades:0};
 const server=net.createServer(socket=>{
  socket.setEncoding("utf8");socket.write("220 smtp.test ESMTP\r\n");let buffer="",data=false,message="",current=socket;
  const receive=chunk=>{buffer+=chunk;while(buffer.includes("\r\n")){const end=buffer.indexOf("\r\n"),line=buffer.slice(0,end);buffer=buffer.slice(end+2);
   if(data){if(line==="."){messages.push(message);message="";data=false;current.write("250 queued\r\n");}else message+=`${line}\n`;continue;}
   const command=line.toUpperCase();
   if(command.startsWith("EHLO")||command.startsWith("HELO"))current.write("250-smtp.test\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n");
   else if(command==="STARTTLS"){
    current.write("220 ready for TLS\r\n");current.removeListener("data",receive);current=new tls.TLSSocket(current,{isServer:true,secureContext:context});current.setEncoding("utf8");current.on("data",receive);state.upgrades++;
   }else if(command.startsWith("AUTH"))current.write("235 authenticated\r\n");
   else if(command.startsWith("MAIL")||command.startsWith("RCPT"))current.write("250 ok\r\n");
   else if(command==="DATA"){data=true;current.write("354 end with dot\r\n");}
   else if(command==="QUIT"){current.write("221 bye\r\n");current.end();}
   else if(line)current.write("250 ok\r\n");
  }};
  socket.on("data",receive);
 });
 await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
 return{server,port:server.address().port,messages,state,close:async()=>{await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});}};
}
