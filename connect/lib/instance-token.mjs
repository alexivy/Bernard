import {constants, openSync, closeSync, fstatSync, lstatSync, realpathSync, readSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {parseEnv} from 'node:util';

const LIMIT = 1024 * 1024;
const SERVICES = {observer: {token: 'BERNARD_OBSERVER_TOKEN', port: 'BERNARD_OBSERVER_PORT', origin: 'BERNARD_OBSERVER_ORIGIN', fallback: 9830},
  webchat: {token: 'BERNARD_WEBCHAT_TOKEN', port: 'BERNARD_WEBCHAT_PORT', fallback: 9840}};
const invalid = service => Object.assign(new Error(
  `访问配置不可用；请在实例 config/.env 中配置 ${SERVICES[service]?.token || 'BERNARD_<服务>_TOKEN'}（start.sh --init 新建时自动生成），并确认 config/.env 是 0600 普通文件。`,
), {code: 'INSTANCE_TOKEN_CONFIG_INVALID'});

export const validInstanceToken = token => typeof token === 'string' && /^[\x21-\x7e]{24,256}$/.test(token);

function directory(path) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(path) !== path
    || (info.mode & 0o022) || info.uid !== process.getuid()) throw Error('unsafe directory');
}

function readPrivateFile(filename) {
  let fd;
  try {
    fd = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd), named = lstatSync(filename);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > LIMIT
      || info.nlink !== 1 || info.ino !== named.ino || info.dev !== named.dev) throw Error('unsafe file');
    const bytes = Buffer.alloc(info.size + 1), length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== info.size) throw Error('file changed');
    return bytes.subarray(0, length).toString('utf8');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Reads only this service's browser access settings from the instance config/.env.
 * Other keys in the file (model credentials) are parsed but not returned. */
export function loadInstanceAccess(instanceRoot, service) {
  try {
    if (!Object.hasOwn(SERVICES, service) || typeof instanceRoot !== 'string' || !instanceRoot) throw Error('bad request');
    const root = resolve(instanceRoot), config = join(root, 'config');
    directory(root); directory(config);
    const values = parseEnv(readPrivateFile(join(config, '.env')));
    const keys = SERVICES[service], token = values[keys.token], rawPort = (values[keys.port] || '').trim();
    if (!validInstanceToken(token)) throw Error('missing token');
    if (rawPort && !/^\d{1,5}$/.test(rawPort)) throw Error('bad port');
    const port = rawPort ? Number(rawPort) : keys.fallback;
    if (port < 1 || port > 65535) throw Error('bad port');
    const result={token,port};
    if(keys.origin&&(values[keys.origin]||'').trim())result.advertisedOrigin=values[keys.origin].trim();
    return result;
  } catch { throw invalid(service); }
}

export async function loadInstanceToken(instanceRoot, service) {
  return loadInstanceAccess(instanceRoot, service).token;
}
