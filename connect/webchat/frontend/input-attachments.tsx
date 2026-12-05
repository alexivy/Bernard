import {useEffect,useRef,useState} from 'react';
import type {InputAttachment} from './client.mjs';
import {Icon} from './artifacts';

const isImage=(type:string)=>type==='image/png'||type==='image/jpeg';
const size=(bytes:number)=>bytes>=1048576?`${(bytes/1048576).toFixed(1)} MiB`:bytes>=1024?`${(bytes/1024).toFixed(1)} KiB`:`${bytes} B`;
const draftAttachmentKeys=new WeakMap<File,string>();
let draftAttachmentSequence=0;

type DraftPreviewUrlApi={createObjectURL:(file:Blob)=>string;revokeObjectURL:(url:string)=>void};
type DraftPreview={src:string;release:()=>void};

export function draftAttachmentKey(file:File){
  let key=draftAttachmentKeys.get(file);
  if(!key){key=`draft-attachment-${++draftAttachmentSequence}`;draftAttachmentKeys.set(file,key);}
  return key;
}

export function createDraftPreview(file:File,urlApi:DraftPreviewUrlApi=URL):DraftPreview|null{
  if(!isImage(file.type)&&!/\.(png|jpe?g)$/i.test(file.name))return null;
  const src=urlApi.createObjectURL(file);
  let released=false;
  return {src,release(){if(released)return;released=true;urlApi.revokeObjectURL(src);}};
}

export function shouldFallbackDraftPreview(activeSrc:string,failedSrc:string){return Boolean(activeSrc)&&activeSrc===failedSrc;}

export function DraftAttachments({files,locked,onRemove}:{files:File[];locked:boolean;onRemove:(index:number)=>void}){
  if(!files.length)return null;
  return <ul className="input-attachments" aria-label="待发送附件">{files.map((file,index)=><DraftItem key={draftAttachmentKey(file)} file={file} locked={locked} remove={()=>onRemove(index)} />)}</ul>;
}

function DraftItem({file,locked,remove}:{file:File;locked:boolean;remove:()=>void}){
  const [preview,setPreview]=useState<DraftPreview|null>(null);
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    const next=createDraftPreview(file);
    setPreview(next);setFailed(false);
    return ()=>next?.release();
  },[file]);
  const src=preview?.src??'';
  return <li className="input-file">
    {src&&!failed?<img src={src} alt="" onError={event=>{if(shouldFallbackDraftPreview(src,event.currentTarget.src))setFailed(true);}} />:<Icon name="doc" />}
    <span className="input-file-name"><strong title={file.name}>{file.name}</strong><small>{size(file.size)}</small></span>
    <button className="input-file-remove" type="button" aria-label={`移除 ${file.name}`} disabled={locked} onClick={remove}>×</button>
  </li>;
}

export function SentAttachments({requestId,files}:{requestId:string;files:InputAttachment[]}){
  const [selected,setSelected]=useState<InputAttachment>();
  const dialog=useRef<HTMLDialogElement>(null);
  const path=(file:InputAttachment)=>`/api/requests/${encodeURIComponent(requestId)}/attachments/${file.index}`;
  useEffect(()=>{if(selected&&!dialog.current?.open)dialog.current?.showModal();},[selected]);
  return <><ul className="input-attachments sent-inputs" aria-label="消息附件">{files.map(file=><li key={file.index}>
    {isImage(file.mime)?<button className="input-file" type="button" aria-label={`放大 ${file.name}`} onClick={()=>setSelected(file)}>
      <img src={path(file)} alt="" loading="lazy" /><span className="input-file-name"><strong title={file.name}>{file.name}</strong><small>{size(file.size)}</small></span>
    </button>:<a className="input-file" href={path(file)} aria-label={`下载 ${file.name}`} download={file.name}>
      <Icon name="doc" /><span className="input-file-name"><strong title={file.name}>{file.name}</strong><small>{size(file.size)} · 下载</small></span>
    </a>}
  </li>)}</ul>
  <dialog ref={dialog} className="input-image-dialog" aria-label={selected?.name} onClose={()=>setSelected(undefined)} onClick={event=>{if(event.target===event.currentTarget)dialog.current?.close();}}>
    {selected&&<div><div className="input-image-heading"><strong>{selected.name}</strong><button type="button" onClick={()=>dialog.current?.close()} aria-label="关闭放大图片" autoFocus>×</button></div>
      <img src={path(selected)} alt={selected.name} /><p><a href={path(selected)} download={selected.name}>下载原图</a></p></div>}
  </dialog></>;
}

export function useFileDrop(onFiles:(files:File[])=>void){
  const [dragging,setDragging]=useState(false);
  useEffect(()=>{
    let depth=0;
    const hasFiles=(event:DragEvent)=>event.dataTransfer?.types.includes('Files')===true;
    const enter=(event:DragEvent)=>{if(hasFiles(event)){event.preventDefault();depth++;setDragging(true);}};
    const over=(event:DragEvent)=>{if(hasFiles(event)){event.preventDefault();if(event.dataTransfer)event.dataTransfer.dropEffect='copy';setDragging(true);}};
    const reset=()=>{depth=0;setDragging(false);};
    const leave=(event:DragEvent)=>{if(hasFiles(event)&&(--depth<=0||!event.relatedTarget))reset();};
    const drop=(event:DragEvent)=>{if(hasFiles(event)||event.dataTransfer?.files.length){event.preventDefault();onFiles(Array.from(event.dataTransfer?.files??[]));}reset();};
    window.addEventListener('dragenter',enter,true);window.addEventListener('dragover',over,true);
    window.addEventListener('dragleave',leave,true);window.addEventListener('drop',drop,true);
    window.addEventListener('dragend',reset,true);window.addEventListener('blur',reset);
    return ()=>{window.removeEventListener('dragenter',enter,true);window.removeEventListener('dragover',over,true);
      window.removeEventListener('dragleave',leave,true);window.removeEventListener('drop',drop,true);
      window.removeEventListener('dragend',reset,true);window.removeEventListener('blur',reset);};
  },[onFiles]);
  return dragging;
}
