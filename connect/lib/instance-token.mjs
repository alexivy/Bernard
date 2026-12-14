import {readFileSync,statSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {parseEnv} from 'node:util';

const LIMIT = 1024 * 1024;
const SERVICES = {webchat: {token: 'BERNARD_WEBCHAT_TOKEN', port: 'BERNARD_WEBCHAT_PORT', fallback: 9840}};
const invalid = service => Object.assign(new Error(
  `访问配置不可用；请在实例 config/.env 中配置 ${SERVICES[service]?.token || 'BERNARD_<服务>_TOKEN'}（start.sh --init 新建时自动生成），并确认 config/.env 是 0600 普通文件。`,
), {code: 'INSTANCE_TOKEN_CONFIG_INVALID'});

export const validInstanceToken = token => typeof token === 'string' && /^[\x21-\x7e]{24,256}$/.test(token);

/** Reads only this service's browser access settings from the instance config/.env. */
export function loadInstanceAccess(instanceRoot, service) {
  try {
    if (!Object.hasOwn(SERVICES, service) || typeof instanceRoot !== 'string' || !instanceRoot) throw Error('bad request');
    const filename = join(resolve(instanceRoot), 'config', '.env');
    const info = statSync(filename);
    if (!info.isFile() || (info.mode & 0o077) || info.size > LIMIT) throw Error('unsafe file');
    const values = parseEnv(readFileSync(filename, 'utf8'));
    const keys = SERVICES[service], token = values[keys.token], rawPort = (values[keys.port] || '').trim();
    if (!validInstanceToken(token)) throw Error('missing token');
    if (rawPort && !/^\d{1,5}$/.test(rawPort)) throw Error('bad port');
    const port = rawPort ? Number(rawPort) : keys.fallback;
    if (port < 1 || port > 65535) throw Error('bad port');
    return {token, port};
  } catch { throw invalid(service); }
}

export async function loadInstanceToken(instanceRoot, service) {
  return loadInstanceAccess(instanceRoot, service).token;
}
