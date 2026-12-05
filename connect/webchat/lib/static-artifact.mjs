import {SAXParser} from 'parse5-sax-parser';
import {HTML_LIMITS,htmlBytes} from '../../../core/agent/runtime/artifact-html.mjs';

const tags=new Set('h1 h2 h3 h4 h5 h6 p div section article main header footer aside blockquote ul ol li dl dt dd table caption thead tbody tfoot tr th td pre code kbd samp em strong b i s del u small sup sub span hr br'.split(' '));
const skip=new Set('head title script style iframe object embed svg math template noscript audio video canvas button select textarea'.split(' '));
const voidTags=new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const wrappers=new Set(['html','body','html-fragment']);
const maxNodes=4096,maxDepth=48,maxOutputBytes=160*1024;

export async function staticHtml(pkg){
 const file=pkg.files.find(item=>item.path===pkg.entry);
 if(!file||file.type!=='text/html'||file.size>HTML_LIMITS.bytes)return {nodes:[],limited:true};
 const bytes=htmlBytes(file);
 if(bytes.length!==file.size)return {nodes:[],limited:true};
 const roots=[],stack=[];
 let limited=pkg.files.length>1,count=0,textBytes=0,failed=false,visible=false;
 const parser=new SAXParser();
 const stop=()=>{failed=true;parser.stop();};
 const append=node=>{
  const parent=stack.findLast(entry=>entry.node)?.node;
  (parent?.children??roots).push(node);
 };
 const omitted=()=>stack.some(entry=>entry.skip);
 parser.on('startTag',({tagName,attrs,selfClosing})=>{
  if(++count>maxNodes||stack.length>=maxDepth){stop();return;}
  const blocked=omitted()||skip.has(tagName);
  const allowed=tags.has(tagName);
  if(attrs.length||!allowed&&!wrappers.has(tagName))limited=true;
  const node=!blocked&&allowed?{tag:tagName,children:[]}:null;
  if(node)append(node);
  if(!voidTags.has(tagName)&&!(selfClosing&&(tagName==='svg'||tagName==='math')))
   stack.push({tag:tagName,skip:blocked,node});
 });
 parser.on('endTag',({tagName})=>{
  if(++count>maxNodes){stop();return;}
  const index=stack.findLastIndex(entry=>entry.tag===tagName);
  if(index<0)return;
  const boundary=stack.findIndex(entry=>entry.skip);
  if(boundary!==-1&&index<boundary)return;
  stack.length=index;
 });
 parser.on('text',({text})=>{
  textBytes+=Buffer.byteLength(text);
  if(++count>maxNodes||textBytes>HTML_LIMITS.bytes){stop();return;}
  if(!omitted()&&(!/^\s*$/.test(text)||stack.some(entry=>entry.node))){
   if(/\S/.test(text))visible=true;
   append(text);
  }
 });
 parser.resume();
 try{await new Promise((resolve,reject)=>{parser.once('error',reject);parser.end(bytes.toString('utf8'),resolve);});}
 catch{return {nodes:[],limited:true};}
 if(failed||Buffer.byteLength(JSON.stringify(roots))>maxOutputBytes)return {nodes:[],limited:true};
 return {nodes:visible?roots:[],limited};
}
