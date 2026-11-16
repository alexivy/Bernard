import { join } from 'node:path';

// Only Android/Termux needs to escape a parent's libtermux-exec interception.
export function nativeLaunch(command, args, environment, platform = process.platform) {
  const env = { ...environment };
  const termux = platform === 'android' || (platform === 'linux' &&
    (Boolean(env.TERMUX_VERSION) || /com\.termux/.test(env.PREFIX || '')));
  if (!termux) return { command, args, env };
  const prefix = env.PREFIX || '/data/data/com.termux/files/usr';
  env.SHELL ||= join(prefix, 'bin/bash');
  delete env.LD_PRELOAD;
  return { command: '/system/bin/env', args: [command === 'codex' ? join(prefix, 'bin/codex') : command, ...args], env };
}
