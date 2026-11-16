import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readFileSync } from 'node:fs';
import tada from './index.ts';
import bernardMem from './bernard-mem/index.ts';
import {createMainContext} from './main-context/index.ts';
import {readConfig} from './config.ts';
import {roleCapabilitiesExtension} from './capabilities-extension.ts';
/** One installer, two composable extensions. Workers explicitly load only Bernard-mem. */
export default function bernard(pi:ExtensionAPI){
  const vision=readFileSync(new URL('../docs/VISION.md',import.meta.url),'utf8');
  bernardMem(pi);createMainContext({stateRoot:cwd=>readConfig(cwd).stateRoot})(pi);roleCapabilitiesExtension('main')(pi);tada(pi,{smart:true});
  // Freeze the user-defined purpose for this extension lifetime; do not reread
  // or rewrite this leading section on every turn.
  pi.on('before_agent_start',event=>({systemPrompt:event.systemPrompt+'\n\n[Bernard项目理念]\n'+vision}));
}
