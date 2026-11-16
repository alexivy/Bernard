import {readFileSync} from 'node:fs';

export function promptFile(name:string){
 const text=readFileSync(new URL('../prompts/'+name,import.meta.url),'utf8').trim();
 if(!text)throw Error('empty_bernard_prompt:'+name);
 return text;
}
