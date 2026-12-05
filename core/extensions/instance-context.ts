import {createInstanceContext} from '../agent/src/instance-context.ts';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

export default function instanceContext(pi:ExtensionAPI){
  if(process.env.BERNARD_ROLE==='front')return; // The main assembler owns its snapshot.
  createInstanceContext('worker')(pi);
}
