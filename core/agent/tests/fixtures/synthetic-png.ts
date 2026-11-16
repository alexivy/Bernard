import {deflateSync} from 'node:zlib';
function crc(b:Buffer){let c=0xffffffff;for(const x of b){c^=x;for(let i=0;i<8;i++)c=c&1?(c>>>1)^0xedb88320:c>>>1;}return (c^0xffffffff)>>>0;}
export function png(width:number,height:number,seed=7){const chunk=(type:string,b:Buffer)=>{const a=Buffer.alloc(12+b.length);a.writeUInt32BE(b.length);a.write(type,4);b.copy(a,8);a.writeUInt32BE(crc(a.subarray(4,-4)),a.length-4);return a;};
 const head=Buffer.alloc(13);head.writeUInt32BE(width);head.writeUInt32BE(height,4);head[8]=8;head[9]=2;
 const rows=Buffer.alloc((width*3+1)*height);for(let y=0;y<height;y++)for(let x=1;x<=width*3;x++){seed=(seed*1664525+1013904223)>>>0;rows[y*(width*3+1)+x]=seed>>>24;}
 return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',head),chunk('IDAT',deflateSync(rows)),chunk('IEND',Buffer.alloc(0))]);}
