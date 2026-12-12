#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { dirname,join } from 'node:path';
import { fileURLToPath } from 'node:url';
const cli=join(dirname(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))),'bundle','cli.js');
const child=spawn(process.execPath,[cli,'--no-skills','-e',fileURLToPath(new URL('../src/bernard.ts',import.meta.url)),...process.argv.slice(2)],
  {stdio:'inherit',cwd:process.env.INIT_CWD||process.cwd()});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));
child.on('error',error=>{console.error(error.message);process.exitCode=1;});
child.on('exit',(code,signal)=>{process.exitCode=code??(signal?1:0);});
