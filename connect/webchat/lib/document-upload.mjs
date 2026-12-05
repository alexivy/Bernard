import Busboy from 'busboy';

const fail=(code,status=400)=>Object.assign(new Error(code),{code,status});
const MAX_MARKDOWN=512*1024,MAX_IMAGE=4*1024*1024,MAX_BATCH=32*1024*1024;
function parse(req,mode){
 if(!/^multipart\/form-data\s*;/i.test(String(req.headers['content-type']||'')))throw fail('DOCUMENT_TYPE_UNSUPPORTED',415);
 return new Promise((resolve,reject)=>{
  let parser,total=0,markdown,expectedRevision,editorSessionId,pathMappings='[]',failed=false;const images=[],pending=[];
  const stop=error=>{if(failed)return;failed=true;reject(error);req.unpipe(parser);req.resume();};
  try{parser=Busboy({headers:req.headers,limits:{files:mode==='import'?21:1,fields:mode==='import'?2:3,parts:mode==='import'?23:4,fileSize:MAX_IMAGE,fieldSize:64*1024}});}catch{return reject(fail('DOCUMENT_INVALID_QUERY'));}
  parser.on('field',(name,value,info)=>{
   if(info.valueTruncated)return stop(fail('DOCUMENT_SIZE_LIMIT',413));
   if(name==='pathMappings'&&mode==='import')pathMappings=value;
   else if(name==='expectedRevision'&&mode==='asset')expectedRevision=value;
   else if(name==='editorSessionId'&&mode==='asset')editorSessionId=value;
   else stop(fail('DOCUMENT_INVALID_QUERY'));
  });
  parser.on('file',(name,stream,info)=>{
   const chunks=[];let size=0,limited=false;
   stream.on('limit',()=>{limited=true;});
   stream.on('data',chunk=>{size+=chunk.length;total+=chunk.length;if(total>MAX_BATCH)stop(fail('DOCUMENT_ASSET_SIZE_LIMIT',413));else chunks.push(chunk);});
   const done=new Promise(done=>stream.on('end',()=>{if(failed)return done();if(limited)return stop(fail(name==='markdownFile'?'DOCUMENT_SIZE_LIMIT':'DOCUMENT_ASSET_SIZE_LIMIT',413));const file={name:info.filename,mime:info.mimeType,bytes:Buffer.concat(chunks)};if(mode==='import'&&name==='markdownFile'){if(markdown)return stop(fail('DOCUMENT_INVALID_QUERY'));markdown=file;}else if((mode==='import'&&name==='imageFiles')||(mode==='asset'&&name==='imageFile'&&!images.length))images.push(file);else stop(fail('DOCUMENT_INVALID_QUERY'));done();}));pending.push(done);
  });
  parser.once('error',()=>stop(fail('DOCUMENT_INVALID_QUERY')));
  parser.once('partsLimit',()=>stop(fail('DOCUMENT_SIZE_LIMIT',413)));parser.once('filesLimit',()=>stop(fail('DOCUMENT_ASSET_SIZE_LIMIT',413)));parser.once('fieldsLimit',()=>stop(fail('DOCUMENT_INVALID_QUERY')));
  parser.once('finish',async()=>{await Promise.all(pending);if(failed)return;try{
   if(mode==='import'){
    if(!markdown||markdown.bytes.length<1||markdown.bytes.length>MAX_MARKDOWN||images.length>20)throw fail('DOCUMENT_INVALID_QUERY');
    let mappings;try{mappings=JSON.parse(pathMappings);}catch{throw fail('DOCUMENT_INVALID_QUERY');}
    if(!Array.isArray(mappings))throw fail('DOCUMENT_INVALID_QUERY');resolve({markdown,images,pathMappings:mappings});
   }else{
    if(images.length!==1||!/^[1-9]\d{0,15}$/.test(String(expectedRevision||''))||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(String(editorSessionId||'')))throw fail('DOCUMENT_INVALID_QUERY');
    resolve({expectedRevision:Number(expectedRevision),editorSessionId,image:images[0]});
   }
  }catch(error){reject(error);}});
  req.pipe(parser);
 });
}
export const readDocumentImport=req=>parse(req,'import');
export const readDocumentAsset=req=>parse(req,'asset');
