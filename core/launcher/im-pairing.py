"""One-time original Connect hook/RPC helper. Never starts an AI or executes tools."""
import hmac
import json
import os
from pathlib import Path
import sys
import uuid


def record_pairing(env):
    if env.get('CC_HOOK_EVENT') != 'message.received':
        return False
    code = env.get('BERNARD_PAIR_CODE', '')
    if not code or not hmac.compare_digest(env.get('CC_HOOK_CONTENT', '').strip().encode(), code.encode()):
        return False
    platform = env.get('CC_HOOK_PLATFORM', '')
    route, owner = env.get('CC_HOOK_SESSION_KEY', ''), env.get('CC_HOOK_USER_ID', '')
    if platform != env.get('BERNARD_PAIR_PLATFORM') or not route.startswith(platform + ':') or not owner or any(c in owner for c in ',*\r\n'):
        return False
    result = {'platform': platform, 'route': route, 'owner': owner}
    target = Path(env['BERNARD_PAIR_RESULT'])
    try:
        with target.open('x', encoding='utf-8') as output:
            os.chmod(target, 0o600)
            json.dump(result, output)
    except FileExistsError:
        return False
    return True


def rpc():
    session = str(uuid.uuid4())
    emit = lambda frame: print(json.dumps(frame, ensure_ascii=False), flush=True)
    for line in sys.stdin:
        command = json.loads(line)
        kind = command.get('type')
        data = {'sessionId': session, 'isStreaming': False} if kind == 'get_state' else {}
        emit({'type': 'response', 'id': command.get('id'), 'command': kind, 'success': True, 'data': data})
        if kind == 'prompt':
            emit({'type': 'agent_start'})
            # The authenticated hook, rather than message text, selects the route.
            paired = Path(os.environ['BERNARD_PAIR_RESULT']).is_file()
            text = '绑定请求已收到，请返回终端完成配置。' if paired else '当前处于接入设置，请按终端提示发送绑定码。'
            emit({'type': 'agent_end', 'messages': [{'role': 'assistant', 'content': [{'type': 'text', 'text': text}], 'stopReason': 'stop'}]})
            emit({'type': 'agent_settled'})


if __name__ == '__main__':
    if sys.argv[1:] == ['hook']:
        record_pairing(os.environ)
    elif sys.argv[1:] == ['rpc']:
        rpc()
    else:
        raise SystemExit(2)
