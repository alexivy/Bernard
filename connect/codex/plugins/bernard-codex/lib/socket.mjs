import { createConnection } from 'node:net';
import { AdapterError } from './config.mjs';

export function requestSocket(path, data, signal) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path); let buffer = Buffer.alloc(0), done = false;
    const finish = (error, value) => {
      if (done) return; done = true;
      signal?.removeEventListener('abort', abort); socket.destroy();
      error ? reject(error) : resolve(value);
    };
    const abort = () => finish(new AdapterError('WAIT_CANCELLED', '停止等待不等于取消已受理事项；请读取原回执。'));
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    socket.setTimeout(12000, () => finish(new AdapterError('BROKER_TIMEOUT', '任务服务响应超时；请用相同回执查询，避免重复派单。')));
    socket.once('error', () => finish(new AdapterError('BROKER_UNAVAILABLE', '现有Bernard任务服务不可用；没有启动替代执行器。')));
    socket.once('connect', () => socket.write(JSON.stringify(data) + '\n'));
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 2000000) return finish(new AdapterError('RESPONSE_TOO_LARGE', '任务服务响应过大，请分页读取。'));
      const end = buffer.indexOf(10); if (end < 0) return;
      try {
        const value = JSON.parse(buffer.subarray(0, end).toString('utf8'));
        if (!value || Array.isArray(value) || typeof value !== 'object' || typeof value.ok !== 'boolean' || value.ok && !Object.hasOwn(value, 'data'))
          return finish(new AdapterError('BROKER_PROTOCOL_ERROR', '任务服务返回格式异常；提交可能已受理，请先读取原回执。'));
        value.ok ? finish(null, value.data) : finish(new AdapterError('BROKER_REJECTED', String(value.error || '请求被现有任务服务拒绝。')));
      } catch { finish(new AdapterError('BROKER_PROTOCOL_ERROR', '任务服务返回格式异常。')); }
    });
    socket.once('end', () => { if (!done) finish(new AdapterError('BROKER_CLOSED', '任务服务提前断开。')); });
  });
}
