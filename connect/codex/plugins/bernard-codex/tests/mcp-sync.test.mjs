import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('independent MCP sync replaces its old approval block without approving tools or changing user configuration', () => {
  const root = mkdtempSync(join(tmpdir(), 'bernard-mcp-sync-'));
  try {
    const home = join(root, 'home'), bin = join(root, 'bin');
    for (const directory of [join(home, '.pi/agent'), join(home, '.codex'), bin]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(home, '.pi/agent/mcp.json'), JSON.stringify({ mcpServers: { reports: { url: 'https://fixture.invalid/mcp' } } }));
    writeFileSync(join(home, '.codex/config.toml'), 'model="synthetic-model"\n[mcp_servers.user_owned]\nurl="https://user.invalid/mcp"\n' +
      '# BEGIN BERNARD PI MCP MIRROR\n[mcp_servers.reports]\nurl="https://old.invalid/mcp"\n[mcp_servers.reports.tools.query_records]\napproval_mode="approve"\n# END BERNARD PI MCP MIRROR\n');
    const script = join(bin, 'sync-pi-mcp.py');
    copyFileSync(fileURLToPath(new URL('../bin/sync-pi-mcp.py', import.meta.url)), script);
    // A leftover file from the old installer must not reintroduce implicit grants.
    writeFileSync(join(bin, 'read-approvals.json'), JSON.stringify({ reports: { tools: ['query_records'], url_host: 'fixture.invalid', url_scheme: 'https' } }));
    const probe = [
      'from pathlib import Path', 'import json,runpy,sys,tomllib',
      'module=runpy.run_path(sys.argv[1]);home=Path(sys.argv[2])',
      'first=module["sync"](home);second=module["sync"](home)',
      'config=tomllib.loads((home/".codex/config.toml").read_text())',
      'print(json.dumps({"first":first,"second":second,"config":config}))',
    ].join('\n');
    const output = JSON.parse(execFileSync(process.env.BERNARD_PYTHON || 'python3', ['-B', '-c', probe, script, home], { encoding: 'utf8' }));
    assert.equal(output.first.changed, true);assert.equal(output.second.changed, false);
    assert.equal(output.config.model, 'synthetic-model');
    assert.deepEqual(output.config.mcp_servers.user_owned, { url: 'https://user.invalid/mcp' });
    assert.equal(output.config.mcp_servers.reports.url, 'https://fixture.invalid/mcp');
    assert.equal(output.config.mcp_servers.reports.default_tools_approval_mode, 'writes');
    assert.equal(Object.hasOwn(output.config.mcp_servers.reports, 'tools'), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('generated stdio config works with the plugin outside home and uses the actual interpreter',()=>{
  const root=mkdtempSync(join(tmpdir(),'mcp-relocated-'));
  try{
    const home=join(root,'home'),bin=join(root,'plugin location'),cwd=join(root,'project');
    for(const dir of [join(home,'.pi/agent'),join(home,'.codex'),bin,cwd])mkdirSync(dir,{recursive:true});
    for(const file of ['sync-pi-mcp.py','pi-mcp-stdio.py'])copyFileSync(fileURLToPath(new URL('../bin/'+file,import.meta.url)),join(bin,file));
    writeFileSync(join(home,'.pi/agent/mcp.json'),JSON.stringify({mcpServers:{synthetic:{command:process.execPath,args:['-e','console.log(JSON.stringify({cwd:process.cwd(),arg:process.argv[1]}))','a b;literal'],cwd}}}));
    writeFileSync(join(home,'.codex/config.toml'),'model="synthetic"\n');
    const probe=`from pathlib import Path
import json,runpy,sys,tomllib
module=runpy.run_path(sys.argv[1]);home=Path(sys.argv[2]);module['sync'](home)
print(json.dumps({'python':sys.executable,'server':tomllib.loads((home/'.codex/config.toml').read_text())['mcp_servers']['synthetic']}))`;
    const output=JSON.parse(execFileSync(process.env.BERNARD_PYTHON||'python3',['-B','-c',probe,join(bin,'sync-pi-mcp.py'),home],{encoding:'utf8'}));
    assert.equal(output.server.command,output.python);
    assert.deepEqual(output.server.args,[realpathSync(join(bin,'pi-mcp-stdio.py')),'synthetic','--home',home]);
    const result=JSON.parse(execFileSync(output.server.command,output.server.args,{encoding:'utf8'}));
    assert.deepEqual(result,{cwd:realpathSync(cwd),arg:'a b;literal'});
  }finally{rmSync(root,{recursive:true,force:true});}
});
