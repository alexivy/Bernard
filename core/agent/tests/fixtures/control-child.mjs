import {Socket} from 'node:net';
import {ControlChannel,FRAME_BYTES} from '../../runtime/branch-process.ts';
const socket=new Socket({fd:3,readable:true,writable:true});let run;
const channel=new ControlChannel(socket,async frame=>{
 if(frame.type==='stop'){socket.destroy();process.exit(0);}
 if(frame.type!=='request')return;
 const reply=data=>channel.send({type:'reply',id:frame.id,ok:true,data});
 if(frame.op==='hang'){run=frame.id;return;}
 if(frame.op==='finish'){if(run)channel.send({type:'reply',id:run,ok:true,data:'synthetic-finished'});reply({finished:true});return;}
 if(frame.op==='zero'){process.exit(0);}
 if(frame.op==='signal'){process.kill(process.pid,'SIGTERM');return;}
 if(frame.op==='bad-frame'){socket.write(Buffer.alloc(FRAME_BYTES+1,120));return;}
 if(frame.op==='logs'){for(let i=0;i<512;i++)if(!process.stderr.write('synthetic-private-diagnostic '.repeat(256)))await new Promise(r=>process.stderr.once('drain',r));return;}
 if(frame.op==='duplicate'){reply({one:true});reply({one:false});return;}
 reply({ready:true});
},()=>process.exit(1));
socket.on('close',()=>process.exit(0));
