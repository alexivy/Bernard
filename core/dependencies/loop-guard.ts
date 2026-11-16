import {readFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

export const LOOP_GUARD_ENV={LOOP_GUARD_ENABLED:'true',LOOP_GUARD_WARN_THRESHOLD:'3',LOOP_GUARD_BLOCK_THRESHOLD:'5',LOOP_GUARD_ABORT_THRESHOLD:'3',LOOP_GUARD_IGNORE_TOOLS:'',LOOP_GUARD_IGNORE_ERRORS:'false',LOOP_GUARD_USE_TERMINATE:'false'};
export function loopGuardPath(root=fileURLToPath(new URL('../../node_modules/pi-death-loop-guard/',import.meta.url))){
 const pkg=JSON.parse(readFileSync(join(root,'package.json'),'utf8')),entry=join(root,'extensions/loop-guard.ts');
 if(pkg.name!=='pi-death-loop-guard'||pkg.version!=='0.1.2'||!existsSync(entry))throw Error('需要原版 pi-death-loop-guard@0.1.2；请运行 install.sh');
 return entry;
}
export const loopGuardExtensionPath=()=>{loopGuardPath();return fileURLToPath(new URL('../extensions/loop-guard.ts',import.meta.url));};
