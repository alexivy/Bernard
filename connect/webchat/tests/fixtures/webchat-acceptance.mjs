#!/usr/bin/env node
import {createHash} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {PhotonImage} from '@silvia-odwyer/photon-node';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function acceptancePng(){
 const width=320,height=180,pixels=new Uint8Array(width*height*4);
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){
  const offset=(y*width+x)*4,inSquare=x>=40&&x<120&&y>=50&&y<130,inCircle=(x-240)**2+(y-90)**2<=40**2;
  const color=inSquare?[220,35,45]:inCircle?[35,85,220]:[248,248,244];
  pixels.set([...color,255],offset);
 }
 const image=new PhotonImage(pixels,width,height);
 try{return Buffer.from(image.get_bytes());}finally{image.free();}
}

export async function createAcceptanceFixtures(output){
 const directory=resolve(output);mkdirSync(directory,{recursive:true,mode:0o700});
 const image=acceptancePng(),begin='BEGIN_MARKER_VISIBLE',tail='TAIL_MARKER_MUST_NOT_BE_CLAIMED';
 const document=Buffer.from(`${begin}\nFact A: this marker is at the beginning of the synthetic document.\n${'多字节边界🙂-'.repeat(1800)}\n${tail}\nFact B: this line is deliberately beyond the 12 KiB model-visible prefix.\n`);
 const paths={image:join(directory,'webchat-acceptance-image.png'),document:join(directory,'webchat-acceptance-document.md'),manifest:join(directory,'webchat-acceptance-manifest.json')};
 const manifest={version:1,synthetic:true,image:{file:'webchat-acceptance-image.png',sha256:digest(image),bytes:image.length,width:320,height:180,facts:['left red square','right blue circle']},document:{file:'webchat-acceptance-document.md',sha256:digest(document),bytes:document.length,begin_marker:begin,tail_marker:tail,model_visible_budget_bytes:12*1024},questions:['What shape and color are on the left?','What shape and color are on the right?','Which document marker is visible near the beginning?','Do not claim the tail marker unless it is actually present in model-visible input.']};
 writeFileSync(paths.image,image,{mode:0o600});writeFileSync(paths.document,document,{mode:0o600});writeFileSync(paths.manifest,JSON.stringify(manifest,null,2)+'\n',{mode:0o600});
 return paths;
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const output=process.argv[2];if(!output)throw Error('usage: webchat-acceptance.mjs OUTPUT_DIRECTORY');
 console.log(JSON.stringify(await createAcceptanceFixtures(output)));
}
