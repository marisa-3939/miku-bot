"""Real CUDA semantic retrieval and model-unload acceptance in a disposable index."""
import argparse
import contextlib
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import sys
import shutil


@contextlib.contextmanager
def acceptance_directory():
    directory = Path(tempfile.mkdtemp(prefix='miku-vector-acceptance-')).resolve()
    try:
        yield directory
    finally:
        if directory.parent != Path(tempfile.gettempdir()).resolve() or not directory.name.startswith('miku-vector-acceptance-'):
            raise ValueError('Unexpected cleanup path')
        deadline = time.monotonic() + 5
        while True:
            try:
                shutil.rmtree(directory)
                break
            except PermissionError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.1)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    args = parser.parse_args()
    original = json.loads(Path(args.config).read_text(encoding='utf-8'))
    token = Path(original['tokenFile']).read_text().strip()
    with acceptance_directory() as directory:
        root = Path(directory)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        config = {**original, 'port': port, 'database': str(root / 'vectors.sqlite'), 'idleSeconds': 2}
        path = root / 'config.json'
        path.write_text(json.dumps(config), encoding='utf-8')
        def request(route, body=None, authorized=True):
            payload = None if body is None else json.dumps(body).encode()
            req = urllib.request.Request(f'http://127.0.0.1:{port}{route}', data=payload,
                headers={'authorization': 'Bearer ' + (token if authorized else 'incorrect'), 'content-type': 'application/json'})
            with urllib.request.urlopen(req, timeout=120) as response:
                return json.load(response)
        def wait(predicate, seconds=90):
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                try:
                    value = predicate()
                    if value:
                        return value
                except (urllib.error.URLError, TimeoutError):
                    pass
                time.sleep(0.1)
            raise TimeoutError('Acceptance condition did not become true')
        with (root / 'service.log').open('w', encoding='utf-8') as log:
            process = subprocess.Popen([sys.executable, str(Path(__file__).with_name('server.py')), '--config', str(path)], stdout=log, stderr=log,
                                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            try:
                initial = wait(lambda: request('/status'))
                assert not initial['loaded']
                try:
                    request('/status', authorized=False)
                    raise AssertionError('Unauthenticated API was accepted')
                except urllib.error.HTTPError as error:
                    assert error.code == 403
                for identity, text in [('kyoto', '京都；旅行；订旅馆；住宿'), ('meal', '午饭；拉面；餐厅'), ('coding', '程序；调试；修复错误')]:
                    request('/index', {'id': identity, 'revision': 1, 'operation': 'upsert', 'text': text, 'namespace': 'test'})
                candidates = [{'id': identity, 'revision': 1} for identity in ['kyoto', 'meal', 'coding']]
                result = request('/search', {'query': '以前去日本旅游时住在哪里', 'candidates': candidates, 'exclude': []})
                assert result['results'][0]['id'] == 'kyoto', result
                excluded = request('/search', {'query': '日本旅游住宿', 'candidates': candidates, 'exclude': ['kyoto']})
                assert all(item['id'] != 'kyoto' for item in excluded['results'])
                restricted = request('/search', {'query': '日本旅游住宿', 'candidates': [{'id': 'meal', 'revision': 1}], 'exclude': []})
                assert [item['id'] for item in restricted['results']] == ['meal']
                stale = request('/search', {'query': '日本旅游住宿', 'candidates': [{'id': 'kyoto', 'revision': 2}], 'exclude': []})
                assert stale['results'] == []
                unloaded = wait(lambda: (status if not (status := request('/status'))['loaded'] else None), 15)
                assert unloaded['lastUnloadReason'] == 'idle_timeout'
                # Reconfigure pressure to a deterministic injectable threshold, retaining the real GPU telemetry path.
                request('/shutdown', {}); process.wait(timeout=15)
                config['pressureMemoryRatio'] = 0
                config['idleSeconds'] = 300
                path.write_text(json.dumps(config), encoding='utf-8')
                process = subprocess.Popen([sys.executable, str(Path(__file__).with_name('server.py')), '--config', str(path)], stdout=log, stderr=log,
                                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
                wait(lambda: request('/status'))
                request('/search', {'query': '日本旅游住宿', 'candidates': candidates, 'exclude': []})
                pressure = wait(lambda: (status if not (status := request('/status'))['loaded'] and status['lastUnloadReason'] == 'gpu_pressure' else None), 15)
                assert pressure['gpu']['available']
                print(json.dumps({'semanticTop1': result['results'][0]['id'], 'authorization': 'passed', 'exclude': 'passed',
                    'revisionFilter': 'passed', 'idleUnload': unloaded['lastUnloadReason'], 'pressureUnload': pressure['lastUnloadReason'],
                    'pressureTest': 'injected threshold with real GPU telemetry', 'gpu': pressure['gpu']}, ensure_ascii=False), flush=True)
            except Exception:
                log.flush()
                print((root / 'service.log').read_text(encoding='utf-8')[-16000:], file=sys.stderr)
                raise
            finally:
                if process.poll() is None:
                    try:
                        request('/shutdown', {}); process.wait(timeout=15)
                    except Exception:
                        if sys.platform == 'win32':
                            subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                        else:
                            process.kill()
                        process.wait(timeout=15)


if __name__ == '__main__':
    main()
