import {fileURLToPath} from 'node:url';
import {NativeHostClient} from '../../lib/native-host-client.mjs';

export class ClaudeClient extends NativeHostClient{
  constructor(options={}){
    super({
      timeoutMs:15000,
      ...options,
      hostScript:fileURLToPath(new URL('./sdk-host.mjs',import.meta.url)),
      errorPrefix:'claude_host',
      readyError:'claude_sdk_public_api_missing',
    });
  }
}
