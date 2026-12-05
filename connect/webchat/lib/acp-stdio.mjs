#!/usr/bin/env node
// Local ACP stdio transport. The spawning client must already be trusted with the
// instance's private ingress and Webchat credentials. No listener, login bypass or new main.
import {isAbsolute} from 'node:path';
import {createAttachmentSubject,createConfigLoader} from './config.mjs';
import {openAcpTransport} from './acp-client.mjs';
import {acpLine,readAcpLines,ACP_WIRE_LIMIT} from '../../../core/agent/runtime/acp-wire.mjs';

let close=()=>{},stop=()=>{};
try{
  const [flag,root,...extra]=process.argv.slice(2);
  if(flag!=='--root'||!root||!isAbsolute(root)||extra.length)throw Error();
  const {load}=createConfigLoader(root),authority=createAttachmentSubject(root),subject=authority();
  if(!subject)throw Error();
  close=openAcpTransport({loadConfig:load,subject,validateSubject(){if(authority()!==subject)throw Error();},
    onReady(send){stop=readAcpLines(process.stdin,line=>{try{send(JSON.parse(line));}catch{close();}},()=>close());},
    onFrame(frame){if(process.stdout.writableLength>ACP_WIRE_LIMIT){close();return;}process.stdout.write(acpLine(frame));},
    onClose(){stop();process.stdin.destroy();if(!process.stdin.readableEnded){process.exitCode=1;process.stderr.write('ACP connection closed.\n');}},
  });
  process.stdin.on('error',()=>close());process.stdin.once('end',()=>close());process.stdout.on('error',()=>close());
}catch{process.stderr.write('ACP unavailable. Specify --root with an authorized absolute instance root.\n');process.exitCode=1;}
