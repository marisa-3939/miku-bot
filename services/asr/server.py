"""Authenticated loopback ASR API owns bounded uploads, conversion and a disposable CUDA worker."""
import argparse
from collections import deque
import concurrent.futures
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import wave

import importlib.util
_pressure_path = Path(__file__).with_name('gpu_pressure.py')
if not _pressure_path.is_file():
    _pressure_path = Path(__file__).parent.parent / 'gpu' / 'gpu_pressure.py'
_pressure_spec = importlib.util.spec_from_file_location('miku_gpu_pressure', _pressure_path)
_pressure_module = importlib.util.module_from_spec(_pressure_spec)
_pressure_spec.loader.exec_module(_pressure_module)


class AsrError(Exception):
    """Stable error code and HTTP status, without private filesystem details."""
    def __init__(self, code, status=422):
        super().__init__(code)
        self.code = code
        self.status = status


class Engine:
    """One inference lock serializes model loading, requests and pressure unloading."""
    def __init__(self, config):
        self.config = config
        self.pending = 0
        self.active = 0
        self.state_lock = threading.Lock()
        self.inference_lock = threading.Lock()
        self.worker = None
        self.reader = None
        self.output = queue.Queue()
        self.last_active = time.monotonic()
        self.loaded = False
        self.failure = None
        self.last_unload = None
        self.pressure_observed = False
        self.samples = deque()
        self.pressure_detector = _pressure_module.Pressure(config)
        self.high_since = None
        self.telemetry = {'available': False}
        self.stopping = threading.Event()
        self.executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
        self.token = Path(config['tokenFile']).read_text(encoding='utf-8').strip()
        if len(self.token) < 32 or '\n' in self.token or '\r' in self.token:
            raise ValueError('ASR_CREDENTIAL_INVALID')
        self.version = config['modelSha256']
        self.nvml = None
        try:
            import pynvml
            pynvml.nvmlInit()
            self.nvml = pynvml
            self.gpu = pynvml.nvmlDeviceGetHandleByIndex(config.get('gpu', 0))
        except Exception as error:
            print(json.dumps({'event': 'gpu_monitor_unavailable', 'error': type(error).__name__}), flush=True)
        self.monitor = threading.Thread(target=self._monitor, daemon=True)
        self.monitor.start()

    def status(self):
        with self.state_lock:
            return {'version': self.version, 'model': 'SenseVoiceSmall', 'loaded': self.loaded,
                    'queue': self.pending, 'active': self.active, 'error': self.failure,
                    'lastUnloadReason': self.last_unload, 'gpu': self.telemetry,
                    'pressureObserved': self.pressure_observed}

    def reserve(self):
        with self.state_lock:
            if self.stopping.is_set():
                raise AsrError('ASR_STOPPING', 503)
            if self.pending + self.active >= self.config.get('queueLimit', 32):
                raise AsrError('ASR_QUEUE_FULL', 429)
            self.pending += 1

    def _line(self, timeout):
        try:
            line = self.output.get(timeout=timeout)
        except queue.Empty as error:
            raise AsrError('ASR_WORKER_TIMEOUT', 504) from error
        if line is None:
            raise AsrError('ASR_WORKER_EXITED', 503)
        try:
            return json.loads(line)
        except ValueError as error:
            raise AsrError('ASR_WORKER_PROTOCOL', 503) from error

    def _load(self, timeout):
        if self.worker:
            return
        self.output = queue.Queue()
        self.worker = subprocess.Popen([sys.executable, self.config.get('workerScript', str(Path(__file__).with_name('worker.py'))),
            '--model', self.config['model'], '--device', f"cuda:{self.config.get('gpu', 0)}"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None, text=True, encoding='utf-8',
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)
        worker = self.worker
        output = self.output
        def read():
            try:
                for line in worker.stdout:
                    output.put(line)
            except (UnicodeError, OSError) as error:
                print(json.dumps({'event': 'worker_protocol_failed', 'error': type(error).__name__}), flush=True)
            finally:
                output.put(None)
        self.reader = threading.Thread(target=read, daemon=True)
        self.reader.start()
        if self._line(timeout) != {'ready': True}:
            raise AsrError('ASR_LOAD_FAILED', 503)
        self.loaded = True
        self.samples.clear()
        self.pressure_detector.reset()
        self.high_since = None
        self.pressure_observed = False

    def _unload(self, reason):
        worker = self.worker
        if worker:
            worker.terminate()
            try:
                worker.wait(timeout=self.config.get('stopTimeoutSeconds', 10))
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait(timeout=10)
            if self.reader:
                self.reader.join(timeout=2)
            worker.stdin.close()
            worker.stdout.close()
        self.worker = None
        self.reader = None
        self.loaded = False
        self.samples.clear()
        self.pressure_detector.reset()
        self.high_since = None
        self.pressure_observed = False
        self.last_unload = reason
        print(json.dumps({'event': 'model_unloaded', 'reason': reason}), flush=True)

    def transcribe(self, audio, deadline):
        with self.inference_lock:
            with self.state_lock:
                self.pending -= 1
                self.active += 1
            try:
                if self.stopping.is_set():
                    raise AsrError('ASR_STOPPING', 503)
                with tempfile.TemporaryDirectory(prefix='miku-asr-', dir=self.config['temporaryDirectory']) as temporary:
                    source, converted = Path(temporary) / 'input.audio', Path(temporary) / 'input.wav'
                    source.write_bytes(audio)
                    remaining = lambda: max(0.01, deadline - time.monotonic())
                    if deadline <= time.monotonic():
                        raise AsrError('ASR_TIMEOUT', 504)
                    try:
                        subprocess.run([self.config['ffmpeg'], '-nostdin', '-hide_banner', '-loglevel', 'error',
                            '-protocol_whitelist', 'file,pipe', '-i', str(source), '-vn', '-ac', '1', '-ar', '16000',
                            '-t', str(self.config.get('maximumSeconds', 300) + 1), '-c:a', 'pcm_s16le', str(converted)],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=remaining(),
                            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)
                    except subprocess.CalledProcessError as error:
                        raise AsrError('ASR_DECODE_FAILED') from error
                    with wave.open(str(converted), 'rb') as wav:
                        seconds = wav.getnframes() / wav.getframerate()
                    if seconds > self.config.get('maximumSeconds', 300):
                        raise AsrError('ASR_AUDIO_TOO_LONG', 413)
                    if seconds == 0:
                        return {'text': '', 'language': 'nospeech', 'tags': [], 'model': self.version, 'status': 'empty'}
                    self._load(remaining())
                    self.worker.stdin.write(json.dumps({'file': str(converted)}) + '\n')
                    self.worker.stdin.flush()
                    result = self._line(remaining())
                    if 'error' in result:
                        raise AsrError(result['error'], 503)
                    self.failure = None
                    return {**result, 'model': self.version, 'status': 'ready' if result['text'] else 'empty'}
            except Exception as error:
                self.failure = error.code if isinstance(error, AsrError) else 'ASR_FAILED'
                self._unload('request_failed')
                raise
            finally:
                with self.state_lock:
                    self.active -= 1
                    self.last_active = time.monotonic()

    def _monitor(self):
        while not self.stopping.wait(1):
            now = time.monotonic()
            if self.nvml:
                try:
                    memory = self.nvml.nvmlDeviceGetMemoryInfo(self.gpu)
                    utilization = self.nvml.nvmlDeviceGetUtilizationRates(self.gpu).gpu
                    self.telemetry = {'available': True, 'usedMiB': memory.used // 1048576,
                                      'totalMiB': memory.total // 1048576, 'utilization': utilization}
                    if self.loaded:
                        pressure = self.pressure_detector.observe(now, memory.used, memory.total, utilization, self.active != 0)
                        self.pressure_observed = self.pressure_observed or pressure
                except Exception as error:
                    self.telemetry = {'available': False, 'error': type(error).__name__}
            with self.state_lock:
                idle = self.pending == 0 and self.active == 0
            if idle and self.loaded and (self.pressure_observed or now - self.last_active >= self.config.get('idleSeconds', 300)):
                with self.inference_lock:
                    with self.state_lock:
                        idle = self.pending == 0 and self.active == 0
                    if idle:
                        self._unload('gpu_pressure' if self.pressure_observed else 'idle_timeout')

    def close(self):
        self.stopping.set()
        self.monitor.join(timeout=3)
        self.executor.shutdown(wait=True, cancel_futures=False)
        with self.inference_lock:
            self._unload('shutdown')
        if self.nvml:
            self.nvml.nvmlShutdown()


def handler(engine):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, status, value):
            data = json.dumps(value, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass  # The receipt owner may have cancelled; no external effect occurred.

        def authorized(self):
            return hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + engine.token)

        def do_GET(self):
            if not self.authorized():
                return self.reply(401, {'error': 'UNAUTHORIZED'})
            self.reply(200, engine.status()) if self.path == '/status' else self.reply(404, {'error': 'NOT_FOUND'})

        def do_POST(self):
            if not self.authorized():
                return self.reply(401, {'error': 'UNAUTHORIZED'})
            if self.path == '/shutdown':
                self.reply(200, {'stopping': True})
                engine.stopping.set()
                threading.Thread(target=self.server.shutdown, daemon=True).start()
                return
            if self.path != '/v1/audio/transcriptions':
                return self.reply(404, {'error': 'NOT_FOUND'})
            reserved = False
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if size <= 0 or size > engine.config['maximumBytes']:
                    raise AsrError('ASR_UPLOAD_SIZE', 413)
                engine.reserve()
                reserved = True
                self.connection.settimeout(engine.config.get('uploadTimeoutSeconds', 15))
                audio = self.rfile.read(size)
                if len(audio) != size:
                    raise AsrError('ASR_UPLOAD_INCOMPLETE', 400)
                deadline = time.monotonic() + engine.config.get('requestTimeoutSeconds', 120)
                future = engine.executor.submit(engine.transcribe, audio, deadline)
                reserved = False
                result = future.result()
                identity = self.headers.get('X-Request-ID', '')[:512]
                print(json.dumps({'event': 'transcription_completed', 'requestId': identity, 'status': result['status']}), flush=True)
                self.reply(200, {**result, 'requestId': identity})
            except AsrError as error:
                self.reply(error.status, {'error': error.code})
            except Exception as error:
                print(json.dumps({'event': 'request_failed', 'error': type(error).__name__}), flush=True)
                self.reply(503, {'error': 'ASR_FAILED'})
            finally:
                if reserved:
                    with engine.state_lock:
                        engine.pending -= 1
    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    config = json.loads(Path(parser.parse_args().config).read_text(encoding='utf-8'))
    for key, default in [('maximumBytes', 20 * 1024 * 1024), ('maximumSeconds', 300), ('queueLimit', 32),
                         ('requestTimeoutSeconds', 120), ('idleSeconds', 300), ('uploadTimeoutSeconds', 15),
                         ('stopTimeoutSeconds', 10), ('pressureGrowthMiB', 512), ('pressureGrowthSeconds', 3),
                         ('pressureUtilizationSeconds', 5)]:
        value = config.get(key, default)
        if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
            raise ValueError('Invalid ASR configuration: ' + key)
    if not 1024 <= config.get('port', 31883) <= 65535 or not 0 < config.get('pressureMemoryRatio', .9) <= 1:
        raise ValueError('Invalid ASR port or memory-pressure threshold')
    if not 0 <= config.get('pressureUtilization', 90) <= 100 or not isinstance(config.get('gpu', 0), int):
        raise ValueError('Invalid ASR GPU configuration')
    if not Path(config['ffmpeg']).is_file() or not Path(config['model']).is_dir():
        raise ValueError('ASR_INSTALLATION_MISSING')
    manifest = json.loads(Path(config['manifest']).read_text(encoding='utf-8'))
    if hashlib.sha256(json.dumps(manifest['files'], sort_keys=True).encode()).hexdigest() != config['modelSha256']:
        raise ValueError('ASR_MANIFEST_CHANGED')
    for item in manifest['files']:
        path = Path(config['model']) / item['path']
        if hashlib.file_digest(path.open('rb'), 'sha256').hexdigest() != item['sha256']:
            raise ValueError('ASR_MODEL_CHANGED')
    scratch = Path(config['temporaryDirectory'])
    scratch.mkdir(parents=True, exist_ok=True)
    scratch = scratch.resolve()
    for stale in scratch.glob('miku-asr-*'):
        if stale.is_symlink() or stale.is_junction() or not stale.resolve().is_relative_to(scratch):
            raise ValueError('ASR_TEMPORARY_PATH_CHANGED')
        if stale.is_dir():
            shutil.rmtree(stale)
    engine = Engine(config)
    server = ThreadingHTTPServer(('127.0.0.1', config.get('port', 31883)), handler(engine))
    try:
        print(json.dumps({'event': 'ready', 'port': server.server_port, 'model': 'SenseVoiceSmall'}), flush=True)
        server.serve_forever()
    finally:
        server.server_close()
        engine.close()


if __name__ == '__main__':
    main()
