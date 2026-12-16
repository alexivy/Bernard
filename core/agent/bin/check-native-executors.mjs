import {resolve} from 'node:path';
import {readNativeExecutorOptions} from '../runtime/native-execution-options.mjs';
import {readNativeExecutorContext} from '../runtime/branch-runtime-context.mjs';
import {validateCodexNativeOptions} from '../../../connect/codex/plugins/bernard-codex/lib/native-options.mjs';
import {validateClaudeNativeOptions} from '../../../connect/claude-code/lib/native-options.mjs';
import {validateAgyNativeOptions} from '../../../connect/antigravity-cli/lib/native-options.mjs';

try {
  const root=resolve(process.argv[2]||process.cwd());
  validateCodexNativeOptions(readNativeExecutorOptions(root,'codex-cli'));
  validateClaudeNativeOptions(readNativeExecutorOptions(root,'claude-code'));
  validateAgyNativeOptions(readNativeExecutorOptions(root,'antigravity-cli'));
  for(const executor of ['codex-cli','claude-code','antigravity-cli','pi-subagents-sdk'])readNativeExecutorContext(root,executor);
  console.log('原生执行配置检查通过');
} catch(error) {
  console.error(String(error.message||error));
  process.exitCode=1;
}
