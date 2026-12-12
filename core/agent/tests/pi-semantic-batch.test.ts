import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deflateSync} from 'node:zlib';
import {createAssistantMessageEventStream,type Api,type AssistantMessage,type Context,type Model} from '@earendil-works/pi-ai';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import installSemanticBatch,{
  DiskSemanticCache,
  MemorySemanticCache,
  SEMANTIC_BATCH_DEFAULTS,
  computeTileRegions,
  isHighResDenseImage,
  packMultimodalBatches,
  packTextBatches,
  parseSemanticBatchResponse,
  prepareImageTiles,
  runSemanticBatch,
  semanticBatchConfig,
  splitTextIntoChunks,
  type WorkUnit,
} from '../runtime/pi-semantic-batch.ts';

function crc32(buf:Buffer):number{
  let crc=0xffffffff;
  for(let i=0;i<buf.length;i++){
    crc^=buf[i];
    for(let j=0;j<8;j++)crc=(crc>>>1)^(crc&1?0xedb88320:0);
  }
  return (crc^0xffffffff)>>>0;
}
function pngChunk(type:string,data:Buffer):Buffer{
  const head=Buffer.alloc(8);
  head.writeUInt32BE(data.length,0);
  head.write(type,4,4,'ascii');
  const tail=Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4),data])),0);
  return Buffer.concat([head,data,tail]);
}
function makeSolidPng(width:number,height:number,rgb:[number,number,number]=[40,120,200]):Buffer{
  const row=Buffer.alloc(1+width*3);
  row[0]=0;
  for(let x=0;x<width;x++){row[1+x*3]=rgb[0];row[2+x*3]=rgb[1];row[3+x*3]=rgb[2];}
  const raw=Buffer.concat(Array.from({length:height},()=>row));
  const ihdr=Buffer.alloc(13);
  ihdr.writeUInt32BE(width,0);
  ihdr.writeUInt32BE(height,4);
  ihdr[8]=8;ihdr[9]=2;ihdr[10]=0;ihdr[11]=0;ihdr[12]=0;
  return Buffer.concat([
    Buffer.from([137,80,78,71,13,10,26,10]),
    pngChunk('IHDR',ihdr),
    pngChunk('IDAT',deflateSync(raw)),
    pngChunk('IEND',Buffer.alloc(0)),
  ]);
}

const FAKE_MODEL:Model<Api>={
  id:'test-vlm',
  name:'Test VLM',
  api:'openai-responses',
  provider:'synthetic',
  baseUrl:'http://unused.invalid',
  reasoning:true,
  input:['text','image'],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
  contextWindow:128000,
  maxTokens:4096,
};

function okAssistant(text:string):AssistantMessage{
  return {
    role:'assistant',
    content:[{type:'text',text}],
    api:FAKE_MODEL.api,
    provider:FAKE_MODEL.provider,
    model:FAKE_MODEL.id,
    usage:{input:10,output:10,cacheRead:0,cacheWrite:0,totalTokens:20,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
    stopReason:'stop',
    timestamp:Date.now(),
  };
}

function itemIdsFromContext(context:Context):string[]{
  const ids:string[]=[];
  for(const m of context.messages){
    if(m.role!=='user'||!Array.isArray(m.content))continue;
    for(const b of m.content){
      if(b.type==='text'){
        for(const match of b.text.matchAll(/=== ITEM id="([^"]+)" ===/g))ids.push(match[1]);
      }
    }
  }
  return ids;
}

function allUserText(context:Context):string{
  return context.messages
    .flatMap(m=>m.role==='user'&&Array.isArray(m.content)?m.content.filter(b=>b.type==='text').map(b=>b.text):[])
    .join('\n');
}

test('semanticBatchConfig validates bounds and rejects unknown fields',()=>{
  const def=semanticBatchConfig('');
  assert.equal(def.thinking,'low');
  assert.equal(def.concurrency,4);
  assert.equal(def.max_items,512);
  assert.equal(def.max_total_images,256);
  assert.equal(def.max_batch_images,5);
  assert.equal(def.max_batch_tiles,8);
  assert.equal(def.auto_high_detail_max,6);
  assert.equal(def.max_inline_text_chars,6000);

  const custom=semanticBatchConfig(JSON.stringify({thinking:'off',concurrency:5,max_batch_images:8,auto_high_detail_max:10,model:'google/gemini-4'}));
  assert.equal(custom.thinking,'off');
  assert.equal(custom.concurrency,5);
  assert.equal(custom.max_batch_images,8);
  assert.equal(custom.auto_high_detail_max,10);
  assert.equal(custom.model,'google/gemini-4');

  for(const bad of ['{bad','[]','{"unknown":1}','{"thinking":"ultra"}','{"concurrency":0}','{"max_inline_text_chars":10}','{"auto_high_detail_max":99}']){
    assert.throws(()=>semanticBatchConfig(bad),/pi_semantic_batch_config_invalid/);
  }
});

test('inline mode strictly rejects oversized text/contexts, text_path, and path+items conflicts',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pi-sem-val-'));
  try{
    const img=join(dir,'a.png');
    writeFileSync(img,makeSolidPng(100,100));
    let called=0;
    const deps={
      cwd:dir,model:FAKE_MODEL,config:{...SEMANTIC_BATCH_DEFAULTS},cache:new MemorySemanticCache(),
      complete:async()=>{called++;return okAssistant('{}');},
    };
    await assert.rejects(
      ()=>runSemanticBatch({prompt:'提炼',items:[{id:'long1',text:'甲'.repeat(6001),images:[img]}]},deps),
      /semantic_batch_text_too_long.*long1\(6001字\)/
    );
    await assert.rejects(
      ()=>runSemanticBatch({prompt:'提炼',contexts:{c1:'乙'.repeat(6001)},items:[{id:'x',context_id:'c1',images:[img]}]},deps),
      /semantic_batch_context_too_long.*c1\(6001字\)/
    );
    await assert.rejects(
      ()=>runSemanticBatch({prompt:'提炼',items:[{id:'x',text_path:img}]},deps),
      /semantic_batch_inline_no_text_path/
    );
    await assert.rejects(
      ()=>runSemanticBatch({path:dir,items:[{id:'x',text:'hi'}]},deps),
      /semantic_batch_input_conflict/
    );
    assert.equal(called,0);
  }finally{
    rmSync(dir,{recursive:true,force:true});
  }
});

test('standard directory contract works with ONLY { path } including symlinked images and safe output placement',async()=>{
  const root=mkdtempSync(join(tmpdir(),'pi-sem-dir-'));
  const externalA=join(root,'external_path_a');
  const workCwd=join(root,'workspace_cwd');
  const externalImgs=join(root,'raw_imgs');
  try{
    mkdirSync(join(externalA,'contexts'),{recursive:true});
    mkdirSync(join(externalA,'items','01_text_only'),{recursive:true});
    mkdirSync(join(externalA,'items','02_with_imgs'),{recursive:true});
    mkdirSync(workCwd,{recursive:true});
    mkdirSync(externalImgs,{recursive:true});

    const realPng=join(externalImgs,'chart.png');
    writeFileSync(realPng,makeSolidPng(160,160,[10,120,210]));

    writeFileSync(join(externalA,'prompt.md'),'提取作者观点与图表数据');
    writeFileSync(join(externalA,'contexts','macro.md'),'宏观背景：长债收益率上行。');
    writeFileSync(join(externalA,'items','01_text_only','text.md'),'纯文本帖子：关注红利安全边际。');
    writeFileSync(join(externalA,'items','01_text_only','context.txt'),'macro');
    writeFileSync(join(externalA,'items','02_with_imgs','text.md'),'带图帖子：营收增速图表如下。');
    writeFileSync(join(externalA,'items','02_with_imgs','question.txt'),'确认同比增速');
    // Symlink image inside directory contract (zero-copy organization).
    symlinkSync(realPng,join(externalA,'items','02_with_imgs','01.png'));

    const out=await runSemanticBatch({path:externalA},{
      cwd:workCwd,
      model:FAKE_MODEL,
      config:{...SEMANTIC_BATCH_DEFAULTS,inline_result_bytes:4096},
      cache:new MemorySemanticCache(),
      complete:async(_m,ctx)=>{
        const ids=itemIdsFromContext(ctx);
        const isMm=ctx.messages.some(m=>m.role==='user'&&Array.isArray(m.content)&&m.content.some(b=>b.type==='image'));
        return okAssistant(JSON.stringify({
          results:ids.map(id=>({id,answer:(isMm?'图文提取:':'文本提取:')+id+' '+'数'.repeat(1600),needs_high_detail:false})),
        }));
      },
    });

    assert.equal(out.stats.total,2);
    assert.equal(out.stats.ok,2);
    assert.equal(out.stats.text_items,1);
    assert.equal(out.stats.multimodal_items,1);
    assert.equal(out.stats.total_images,1);
    assert.equal(out.stats.text_batches,1);
    assert.equal(out.stats.multimodal_batches,1);
    // Spilled output MUST live inside workCwd, NEVER polluting externalA!
    assert.equal(out.truncated_inline,true);
    assert.ok(out.output_path&&out.output_path.startsWith(workCwd));
    assert.equal(existsSync(join(externalA,'results.json')),false,'must never write into external path A');
  }finally{
    rmSync(root,{recursive:true,force:true});
  }
});

test('batch.json manifest supports giant long text chunking and giant multi-image item splitting',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pi-sem-giant-'));
  try{
    const imgDir=join(dir,'imgs');
    mkdirSync(imgDir,{recursive:true});
    const imgs=[0,1,2,3,4].map(i=>{
      const fn=`pic_${i}.png`;
      writeFileSync(join(imgDir,fn),makeSolidPng(140,140,[20+i*40,70,150]));
      return fn;
    });
    const longArticle=join(dir,'huge.md');
    writeFileSync(longArticle,Array.from({length:30},(_,i)=>`第${i+1}段：公司财务表现与行业逻辑分析。`+'详'.repeat(180)).join('\n'));

    const manifest=join(dir,'batch.json');
    writeFileSync(manifest,JSON.stringify({
      prompt:'提取核心要点与每张图表结论',
      base_dir:imgDir,
      items:[
        {id:'giant_post',text_path:longArticle,images:imgs},
        {id:'long_text_only',text_path:longArticle},
      ],
    }));

    const out=await runSemanticBatch({path:dir},{
      cwd:dir,
      model:FAKE_MODEL,
      config:{...SEMANTIC_BATCH_DEFAULTS,max_chunk_text_chars:2200,max_batch_images:2,max_batch_tiles:4,concurrency:2},
      cache:new MemorySemanticCache(),
      complete:async(_m,ctx)=>{
        const sys=ctx.systemPrompt||'';
        if(sys.includes('长文分块提炼助手')){
          return okAssistant('分块提炼要点：营收稳健增长。');
        }
        const ids=itemIdsFromContext(ctx);
        return okAssistant(JSON.stringify({results:ids.map(id=>({id,answer:`提取(${id})`,needs_high_detail:false}))}));
      },
    });

    assert.equal(out.stats.ok,2);
    assert.equal(out.stats.chunked_long_texts,1,'distillLongText cache should reuse across both items sharing identical huge.md');
    assert.equal(out.stats.split_multi_image_items,1);
    const giant=out.results.find(r=>r.id==='giant_post')!;
    assert.equal(giant.status,'ok');
    assert.equal(giant.image_count,5);
    assert.ok(giant.answer?.includes('[配图组 1/3]'));
    assert.ok(giant.answer?.includes('[配图组 3/3]'));
    const textOnly=out.results.find(r=>r.id==='long_text_only')!;
    assert.equal(textOnly.status,'ok');
    assert.ok((textOnly.chunks??0)>=2);
  }finally{
    rmSync(dir,{recursive:true,force:true});
  }
});

test('per-batch timeout AbortError halves batch instead of aborting whole call, and split parents cache cleanly',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pi-sem-timeout-'));
  try{
    const imgs=[0,1,2,3].map(i=>{
      const p=join(dir,`t_${i}.png`);
      writeFileSync(p,makeSolidPng(120,120,[10+i*50,90,150]));
      return p;
    });
    const cache=new DiskSemanticCache(join(dir,'cache'));
    let timedOutOnce=false;
    const out=await runSemanticBatch({
      prompt:'提炼',
      items:[
        {id:'a',text:'帖A',images:[imgs[0]]},
        {id:'b',text:'帖B',images:[imgs[1]]},
        {id:'giant',text:'多图帖',images:imgs},
      ],
    },{
      cwd:dir,
      model:FAKE_MODEL,
      config:{...SEMANTIC_BATCH_DEFAULTS,max_batch_images:2,request_timeout_ms:80,concurrency:1},
      cache,
      complete:async(_m,ctx,opts)=>{
        const ids=itemIdsFromContext(ctx);
        // Simulate a slow multi-item batch that triggers per-batch timeoutController.abort() (while parent signal is NOT aborted).
        if(!timedOutOnce&&ids.length===2&&ids.includes('a')&&ids.includes('b')){
          timedOutOnce=true;
          await new Promise<void>((_,reject)=>{
            opts.signal?.addEventListener('abort',()=>{
              const err=Error('Request was aborted.');
              err.name='AbortError';
              reject(err);
            },{once:true});
          });
        }
        return okAssistant(JSON.stringify({results:ids.map(id=>({id,answer:`ok:${id}`,needs_high_detail:false}))}));
      },
    });
    assert.equal(timedOutOnce,true);
    assert.equal(out.stats.ok,3,'per-batch timeout must halve and recover instead of aborting entire call');
    assert.equal(out.stats.split_multi_image_items,1);

    // Second run must hit cache for ALL 3 items (including split parent giant) with 0 model calls.
    let secondCalls=0;
    const out2=await runSemanticBatch({
      prompt:'提炼',
      items:[
        {id:'a',text:'帖A',images:[imgs[0]]},
        {id:'b',text:'帖B',images:[imgs[1]]},
        {id:'giant',text:'多图帖',images:imgs},
      ],
    },{
      cwd:dir,model:FAKE_MODEL,config:{...SEMANTIC_BATCH_DEFAULTS,max_batch_images:2},cache,
      complete:async()=>{secondCalls++;return okAssistant('{}');},
    });
    assert.equal(secondCalls,0);
    assert.equal(out2.stats.cached,3);
  }finally{
    rmSync(dir,{recursive:true,force:true});
  }
});

test('prepareImageTiles slices tall long screenshots and isHighResDenseImage detects high-MP tables',async()=>{
  assert.equal(isHighResDenseImage(4096,3072,SEMANTIC_BATCH_DEFAULTS),true);
  assert.equal(isHighResDenseImage(1260,8404,SEMANTIC_BATCH_DEFAULTS),false);

  const longPng=makeSolidPng(600,3600,[15,90,180]);
  const regions=computeTileRegions(600,3600,{longAspectRatio:2.2,maxTiles:8,overlapRatio:0.1,targetMaxSide:1280});
  assert.ok(regions.length>=3&&regions.length<=8);
  const tiles=await prepareImageTiles(longPng,'image/png',[600,3600],'standard',SEMANTIC_BATCH_DEFAULTS);
  assert.equal(tiles.length,regions.length);
  for(const t of tiles)assert.ok(t.width>=400&&t.data.length>0);

  const chunks=splitTextIntoChunks('第一段\n'.repeat(200),500,100);
  assert.ok(chunks.length>=2);
});

test('context-affinity packing clusters shared contexts and batch response parser detects missing ids',()=>{
  const mk=(id:string,bytes:number,tiles:number,imgs:number,ctxId?:string,ctxBytes=0):WorkUnit=>({
    unitId:id,parentId:id,sharedContextId:ctxId,sharedContextText:ctxId?'ctx':undefined,sharedContextBytes:ctxBytes,
    textContent:'t',images:Array.from({length:imgs},(_,i)=>({
      index:i+1,resolvedPath:'/tmp/a.png',mime:'image/png',dims:[500,500],rawBytes:100,imageSha:id+i,
      estimatedTiles:1,adaptiveHighRes:false,estimatedEncodedBytes:bytes,
    })),
    cacheKey:id,estimatedTiles:tiles,estimatedEncodedBytes:bytes,estimatedTextBytes:bytes,
  });
  const textBatches=packTextBatches(
    [mk('a1',4000,0,0,'ctxA',1500),mk('b1',4000,0,0,'ctxB',1500),mk('a2',4000,0,0,'ctxA',1500),mk('b2',4000,0,0,'ctxB',1500)],
    'extract',{max_text_batch_bytes:8000,max_text_batch_items:4}
  );
  assert.deepEqual(textBatches.map(b=>b.map(x=>x.unitId)),[['a1','a2'],['b1','b2']]);

  const mmBatches=packMultimodalBatches(
    [mk('a1',300_000,1,1,'ctxA',100_000),mk('b1',300_000,1,1,'ctxB',100_000),mk('a2',300_000,1,1,'ctxA',100_000),mk('b2',300_000,1,1,'ctxB',100_000)],
    'extract',{max_batch_bytes:600_000,max_batch_images:4,max_batch_tiles:8}
  );
  assert.deepEqual(mmBatches.map(b=>b.map(x=>x.unitId)),[['a1','a2'],['b1','b2']]);

  const parsed=parseSemanticBatchResponse('```json\n{"results":[{"id":"a","answer":"ok","needs_high_detail":true,"high_detail_image_indices":[2]}]}\n```',['a','b']);
  assert.equal(parsed.matched.get('a')?.needs_high_detail,true);
  assert.deepEqual(parsed.matched.get('a')?.high_detail_image_indices,[2]);
  assert.deepEqual(parsed.missing,['b']);
});

test('inline mode supports shared contexts, halving retry, missing-id repair, auto high-detail upgrade, and DiskSemanticCache',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pi-sem-run-'));
  try{
    const imgs=[0,1,2].map(i=>{
      const p=join(dir,`img_${i}.png`);
      writeFileSync(p,makeSolidPng(150,150,[20+i*50,60,120]));
      return p;
    });
    const cache=new DiskSemanticCache(join(dir,'cache'));
    const calls:string[][]=[];
    let failFirst=true;
    let dropOnce='i1';
    let seenI2Standard=false;

    const out1=await runSemanticBatch({
      prompt:'提取指标',
      contexts:{postA:'共享背景内容'},
      auto_high_detail_max:2,
      items:[
        {id:'i0',context_id:'postA',images:[imgs[0]]},
        {id:'i1',context_id:'postA',images:[imgs[1]]},
        {id:'i2',context_id:'postA',images:[imgs[2]]},
      ],
    },{
      cwd:dir,
      model:FAKE_MODEL,
      config:{...SEMANTIC_BATCH_DEFAULTS,concurrency:1,max_batch_images:6,max_retries:1},
      cache,
      complete:async(_m,ctx)=>{
        const ids=itemIdsFromContext(ctx);
        calls.push(ids);
        if(failFirst&&ids.length>2){
          failFirst=false;
          assert.equal(allUserText(ctx).split('共享背景内容').length-1,1,'shared context should be hoisted once per batch');
          throw Error('unexpected EOF');
        }
        if(ids.length===1&&ids[0]==='i2'&&seenI2Standard){
          return okAssistant(JSON.stringify({results:[{id:'i2',answer:'高清精确:ROE=18.5%',needs_high_detail:false}]}));
        }
        if(ids.includes('i2'))seenI2Standard=true;
        const results=ids
          .filter(id=>{if(id===dropOnce){dropOnce='';return false;}return true;})
          .map(id=>({id,answer:`标准:${id}`,needs_high_detail:id==='i2'}));
        return okAssistant(JSON.stringify({results}));
      },
    });

    assert.equal(out1.stats.ok,3);
    assert.equal(out1.stats.auto_high_detail_upgraded,1);
    assert.equal(out1.results.find(r=>r.id==='i2')?.answer,'高清精确:ROE=18.5%');
    assert.equal(out1.results.find(r=>r.id==='i2')?.detail_used,'high');

    // Second run with same inline inputs hits DiskSemanticCache with 0 model calls.
    let secondCalls=0;
    const out2=await runSemanticBatch({
      prompt:'提取指标',
      contexts:{postA:'共享背景内容'},
      auto_high_detail_max:2,
      items:[
        {id:'i0',context_id:'postA',images:[imgs[0]]},
        {id:'i2',context_id:'postA',images:[imgs[2]]},
      ],
    },{
      cwd:dir,model:FAKE_MODEL,config:{...SEMANTIC_BATCH_DEFAULTS},cache,
      complete:async()=>{secondCalls++;return okAssistant('{}');},
    });
    assert.equal(secondCalls,0);
    assert.equal(out2.stats.cached,3,'i0 standard + i2 standard + i2 high all hit disk cache');
  }finally{
    rmSync(dir,{recursive:true,force:true});
  }
});

test('native Pi AgentSession invokes semantic_batch({ path }) with ZERO image blocks or raw files entering main context/JSONL',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pi-sem-e2e-'));
  try{
    const batchDir=join(dir,'work_batch');
    mkdirSync(join(batchDir,'items','post_text'),{recursive:true});
    mkdirSync(join(batchDir,'items','post_long_img'),{recursive:true});
    const secretSentinel='RAW_LONG_ARTICLE_SENTINEL_SHOULD_NEVER_ENTER_MAIN_CONTEXT';
    writeFileSync(join(batchDir,'prompt.md'),'提取关键数字');
    writeFileSync(join(batchDir,'items','post_text','text.md'),`${secretSentinel}\n纯文观点：高股息策略。`);
    writeFileSync(join(batchDir,'items','post_long_img','text.md'),'长截图财报分析。');
    writeFileSync(join(batchDir,'items','post_long_img','01.png'),makeSolidPng(600,3200,[25,80,170]));

    const sessionDir=join(dir,'sessions');
    const runtime=await ModelRuntime.create({authPath:join(dir,'auth.json'),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
    const mainTurnImages:number[]=[];
    let subCalls=0;
    let mainStep=0;

    runtime.registerProvider('synthetic',{
      api:'synthetic-in-process',
      apiKey:'fake-only',
      baseUrl:'http://unused.invalid',
      models:[{
        id:'mock-vlm',name:'Mock VLM',reasoning:true,input:['text','image'],
        contextWindow:128000,maxTokens:4096,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
      }],
      streamSimple(model,context,options){
        const stream=createAssistantMessageEventStream();
        queueMicrotask(()=>{
          const isSub=context.messages.some(m=>m.role==='system'&&typeof m.content==='string'&&(m.content.includes('批量文本语义提炼引擎')||m.content.includes('批量图文语义理解引擎')));
          if(isSub){
            subCalls++;
            assert.equal(options?.reasoning,'low');
            const ids=itemIdsFromContext(context as unknown as Context);
            const text=JSON.stringify({results:ids.map(id=>({id,answer:`精炼结论(${id})`,needs_high_detail:false}))});
            const msg:AssistantMessage={
              role:'assistant',content:[{type:'text',text}],api:model.api,provider:model.provider,model:model.id,
              usage:{input:10,output:10,cacheRead:0,cacheWrite:0,totalTokens:20,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
              stopReason:'stop',timestamp:Date.now(),
            };
            stream.push({type:'done',reason:'stop',message:msg});
            return;
          }
          const imgs=context.messages.flatMap(m=>Array.isArray((m as any).content)?(m as any).content.filter((b:any)=>b.type==='image'):[]);
          mainTurnImages.push(imgs.length);
          mainStep++;
          const msg:AssistantMessage=mainStep===1
            ?{
              role:'assistant',
              content:[{type:'toolCall',id:'call_sem_1',name:'semantic_batch',arguments:{path:batchDir}}],
              api:model.api,provider:model.provider,model:model.id,
              usage:{input:10,output:10,cacheRead:0,cacheWrite:0,totalTokens:20,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
              stopReason:'toolUse',timestamp:Date.now(),
            }
            :{
              role:'assistant',
              content:[{type:'text',text:'已完成全部2项语义提炼汇总。'}],
              api:model.api,provider:model.provider,model:model.id,
              usage:{input:10,output:10,cacheRead:0,cacheWrite:0,totalTokens:20,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},
              stopReason:'stop',timestamp:Date.now(),
            };
          stream.push({type:'done',reason:msg.stopReason==='toolUse'?'toolUse':'stop',message:msg});
        });
        return stream;
      },
    });

    const model=runtime.getModel('synthetic','mock-vlm')!;
    const loader=new DefaultResourceLoader({
      cwd:dir,agentDir:dir,noExtensions:true,noPromptTemplates:true,noThemes:true,
      settingsManager:SettingsManager.inMemory({}),extensionFactories:[installSemanticBatch],
    });
    await loader.reload();
    const sm=SessionManager.create(dir,sessionDir);
    const {session}=await createAgentSession({
      cwd:dir,agentDir:dir,modelRuntime:runtime,model,resourceLoader:loader,
      settingsManager:SettingsManager.inMemory({}),sessionManager:sm,
    });
    await session.bindExtensions({mode:'json'});
    assert.ok(session.getActiveToolNames().includes('semantic_batch'));
    await session.prompt('处理 work_batch 并汇总。');
    const sessionFile=sm.getSessionFile()!;
    session.dispose();

    assert.equal(subCalls,2,'1 pure-text batch + 1 multimodal batch');
    assert.deepEqual(mainTurnImages,[0,0]);
    const jsonl=readFileSync(sessionFile,'utf8');
    assert.equal(jsonl.includes('"type":"image"'),false,'0 image blocks in main JSONL');
    assert.equal(jsonl.includes(secretSentinel),false,'raw disk text must never leak into main JSONL');
  }finally{
    rmSync(dir,{recursive:true,force:true});
  }
});
