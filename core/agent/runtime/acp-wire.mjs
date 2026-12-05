// ACP v1 ndjson; cap even an unterminated line before allocating a complete frame.
export const ACP_WIRE_LIMIT=1024*1024;
export function readAcpLines(stream,onLine,onInvalid){
  let chunks=[],size=0,ended=false;
  function consume(chunk){
    if(ended)return;
    // Broker reads the credential preface with setEncoding('utf8'); stdio uses buffers.
    if(typeof chunk==='string')chunk=Buffer.from(chunk,'utf8');
    let start=0;
    while(start<chunk.length){
      const newline=chunk.indexOf(10,start),end=newline<0?chunk.length:newline;
      const part=chunk.subarray(start,end);size+=part.length;
      if(size>ACP_WIRE_LIMIT){stop();onInvalid();return;}
      if(part.length)chunks.push(part);
      if(newline<0)return;
      const line=Buffer.concat(chunks,size).toString('utf8');chunks=[];size=0;
      onLine(line);if(ended||stream.destroyed)return;
      start=newline+1;
    }
  }
  function stop(){ended=true;chunks=[];size=0;stream.off('data',consume);}
  stream.on('data',consume);stream.resume();return stop;
}
export const acpLine=frame=>JSON.stringify(frame)+'\n';
