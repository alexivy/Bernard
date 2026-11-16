import {existsSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export function toolkitWebSocketPath(root=process.env.BERNARD_TOOLKIT_ROOT||fileURLToPath(new URL('../../node_modules/pi-openai-toolkit/',import.meta.url))){
  const installed=resolve(root);
  const entry=join(installed,'src/responses-websocket/extension.ts');
  try{
    const pkg=JSON.parse(readFileSync(join(installed,'package.json'),'utf8'));
    if(pkg.name!=='pi-openai-toolkit'||pkg.version!=='0.25.2'||!existsSync(entry))throw new Error('Unexpected Toolkit package');
  }catch{
    throw new Error(`需要原版 pi-openai-toolkit@0.25.2：请在仓库根运行 npm ci，或设置 BERNARD_TOOLKIT_ROOT。当前路径：${installed}`);
  }
  return entry;
}
