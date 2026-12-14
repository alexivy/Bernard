import {fileURLToPath} from 'node:url';
import {NativeHostClient} from '../../lib/native-host-client.mjs';

export class AgyClient extends NativeHostClient{
  constructor(options={}){
    super({
      timeoutMs:30000,
      ...options,
      hostScript:fileURLToPath(new URL('./acp-host.mjs',import.meta.url)),
      errorPrefix:'agy_host',
      readyError:'agy_acp_host_not_ready',
    });
  }
}
