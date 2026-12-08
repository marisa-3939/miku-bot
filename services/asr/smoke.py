"""Run genuine CUDA recognition behind an owned HTTP listener with injected idle/pressure thresholds."""
import argparse
import io
import json
from pathlib import Path
import re
import tempfile
import threading
import time
import urllib.error
import urllib.request
import wave
from http.server import ThreadingHTTPServer
from server import Engine, handler


def wait_until(predicate, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(.1)
    raise AssertionError('Expected service state was not reached')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--evidence', required=True)
    options = parser.parse_args()
    config = json.loads(Path(options.config).read_text(encoding='utf-8'))
    evidence = Path(options.evidence).resolve()
    evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='asr-smoke-') as temporary:
        config = {**config, 'temporaryDirectory': temporary, 'idleSeconds': 2,
                  'pressureMemoryRatio': 1.1, 'pressureGrowthMiB': 100000,
                  'pressureUtilization': 101}
        engine = Engine(config)
        server = ThreadingHTTPServer(('127.0.0.1', 0), handler(engine))
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        base = f'http://127.0.0.1:{server.server_port}'
        def request(path, data=None, authorized=True):
            headers = {'Content-Type': 'application/octet-stream', 'X-Request-ID': 'owned-asr-smoke'}
            if authorized:
                headers['Authorization'] = 'Bearer ' + engine.token
            started = time.monotonic()
            with urllib.request.urlopen(urllib.request.Request(base + path, data=data, headers=headers), timeout=150) as response:
                return json.load(response), round(time.monotonic() - started, 3)
        result = {'realCuda': True, 'injectedThresholds': True, 'liveQq': False}
        try:
            try:
                request('/status', authorized=False)
                raise AssertionError('Missing token was accepted')
            except urllib.error.HTTPError as error:
                assert error.code == 401
            assert not request('/status')[0]['loaded']
            chinese = (Path(config['model']) / 'example' / 'zh.mp3').read_bytes()
            result['chinese'], result['coldSeconds'] = request('/v1/audio/transcriptions', chinese)
            assert result['chinese']['language'] == 'zh' and len(re.findall(r'[\u4e00-\u9fff]', result['chinese']['text'])) >= 5
            result['firstWorkerPid'] = engine.worker.pid
            wait_until(lambda: not engine.loaded)
            assert engine.last_unload == 'idle_timeout'
            result['idleUnload'] = engine.last_unload
            engine.config['idleSeconds'] = 300
            engine.config['pressureMemoryRatio'] = 0
            english = (Path(config['model']) / 'example' / 'en.mp3').read_bytes()
            result['english'], result['reloadSeconds'] = request('/v1/audio/transcriptions', english)
            assert result['english']['language'] == 'en' and len(result['english']['text']) > 10
            result['secondWorkerPid'] = engine.worker.pid
            assert result['firstWorkerPid'] != result['secondWorkerPid']
            if engine.nvml:
                wait_until(lambda: not engine.loaded)
                assert engine.last_unload == 'gpu_pressure'
                result['pressureUnload'] = engine.last_unload
                result['afterPressure'], result['afterPressureSeconds'] = request('/v1/audio/transcriptions', chinese)
                assert result['afterPressure']['text'] == result['chinese']['text']
            else:
                raise AssertionError('GPU telemetry unavailable; pressure smoke cannot be claimed')
            empty = io.BytesIO()
            with wave.open(empty, 'wb') as wav:
                wav.setnchannels(1); wav.setsampwidth(2); wav.setframerate(16000)
            assert request('/v1/audio/transcriptions', empty.getvalue())[0]['status'] == 'empty'
            try:
                request('/v1/audio/transcriptions', b'not an audio file')
                raise AssertionError('Corrupt audio was accepted')
            except urllib.error.HTTPError as error:
                assert error.code == 422
            assert list(Path(temporary).iterdir()) == []
            result['temporaryFilesRemoved'] = True
            result['status'] = engine.status()
        finally:
            server.shutdown(); thread.join(); server.server_close(); engine.close()
        result['workerExited'] = engine.worker is None
        (evidence / 'result.json').write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
