import {existsSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export function resolveSubagentsRoot(root=process.env.BERNARD_SUBAGENTS_ROOT||fileURLToPath(new URL('../../../node_modules/@tintinweb/pi-subagents/',import.meta.url))){
  const installed=resolve(root);
  try{
    const pkg=JSON.parse(readFileSync(join(installed,'package.json'),'utf8'));
    if(pkg.name!=='@tintinweb/pi-subagents'||pkg.version!=='0.25.0')throw new Error('Unexpected package identity');
    for(const entry of ['dist/agent-manager.js','dist/agent-types.js']){
      if(!existsSync(join(installed,entry)))throw new Error('Missing execution entry');
    }
  }catch{
    throw new Error(`需要 @tintinweb/pi-subagents@0.25.0：请在仓库根运行 npm ci，或将 BERNARD_SUBAGENTS_ROOT 指向该版本的完整安装目录。当前路径：${installed}`);
  }
  return installed;
}
