export const WEB_INPUT_CONTENT_TYPE='application/vnd.bernard.web-input';
export const MAX_WEB_INPUT_HEADER=48*1024;

export function webInputBody({id,text,readingContext,readingSelection,webHandoff},files){
  const header=new TextEncoder().encode(JSON.stringify({id,text,readingContext,readingSelection,webHandoff,files:files.map(file=>({name:file.name,size:file.size}))}));
  const prefix=new DataView(new ArrayBuffer(4));prefix.setUint32(0,header.length);
  return new Blob([prefix.buffer,header,...files],{type:WEB_INPUT_CONTENT_TYPE});
}
