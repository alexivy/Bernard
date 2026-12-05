import {NOTICE_TEXT_LIMIT} from './notice-contract.ts';

export type MainPublicationResult={mode:'silent'}|{mode:'speak';text:string};
/** 批准前的原生正文证明仅存活在当前执行内，不向订阅者投影。 */
export class MainPublication {
 readonly id:string;
 readonly version:number;
 private sealed?:{entry:string;text:string;actionsDigest:string};
 private invalidated=false;
 constructor(id:string,version:number){this.id=id;this.version=version;}
 private invalid():never{this.sealed=undefined;this.invalidated=true;throw Error('main_publication_invalid');}
 accept(data:Record<string,unknown>,actionsDigest:string){
  if(data.action!=='seal_final'||this.invalidated||this.sealed||typeof data.entry!=='string'||!data.entry||data.entry.length>512||typeof data.text!=='string'||data.text.length>NOTICE_TEXT_LIMIT)return this.invalid();
  this.sealed={entry:data.entry,text:data.text,actionsDigest};return {accepted:true};
 }
 settle(id:string,version:number,actionsDigest:string,nativeText:string,answerEntry?:string):MainPublicationResult{
  if(this.invalidated)throw Error('main_publication_invalid');
  if(!this.sealed)throw Error('main_publication_missing');
  const {entry,text}=this.sealed;
  if(this.id!==id||this.version!==version||this.sealed.actionsDigest!==actionsDigest||nativeText!==text||answerEntry!==undefined&&entry!==answerEntry)return this.invalid();
  return text.trim()?{mode:'speak',text}:{mode:'silent'};
 }
}
