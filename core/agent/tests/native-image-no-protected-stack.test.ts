import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const runtime=fileURLToPath(new URL('../runtime/',import.meta.url));
const agent=fileURLToPath(new URL('../',import.meta.url));
const webchat=fileURLToPath(new URL('../../../connect/webchat/',import.meta.url));

test('native Webchat images have no protected execution stack',()=>{
 for(const name of ['main-vision-extension.ts','main-vision.ts','main-private-history.ts','webchat-attachment-model.ts','webchat-image-queue.ts','webchat-image-transport.ts'])
  assert.equal(existsSync(join(runtime,name)),false,name+' still exists');
 const sources=[
  join(runtime,'main-ingress.ts'),join(runtime,'main-service.ts'),join(runtime,'broker.ts'),join(runtime,'extension.ts'),
  join(runtime,'turn-context.ts'),join(runtime,'main-activity.ts'),join(agent,'src/bernard-mem/index.ts'),
  join(agent,'../dependencies/model-proxy.mjs'),join(webchat,'lib/catalog.mjs'),
 ].map(path=>[path,readFileSync(path,'utf8')] as const);
 const forbidden=/BERNARD_MAIN_VISION|MAIN_IMAGE_|main_vision|webMainVision|webMainReceipt|webMainProtected|webModelScope|webNativeHistory|PRIVATE_MAIN_TURN|visionProtected|privateToolIds/;
 for(const [path,source] of sources)assert.doesNotMatch(source,forbidden,path);
});
