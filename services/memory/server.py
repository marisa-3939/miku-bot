"""Authenticated local tag-vector API with an owned, disposable CUDA llama.cpp worker."""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import hmac
import json
import os
import signal
import socket
import sqlite3
import subprocess
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import sqlite_vec

import importlib.util
_pressure_path = Path(__file__).with_name('gpu_pressure.py')
if not _pressure_path.is_file():
    _pressure_path = Path(__file__).parent.parent / 'gpu' / 'gpu_pressure.py'
_pressure_spec = importlib.util.spec_from_file_location('miku_gpu_pressure', _pressure_path)
_pressure_module = importlib.util.module_from_spec(_pressure_spec)
_pressure_spec.loader.exec_module(_pressure_module)


class VectorService:
    """One index writer and inference queue; status reads never load the model."""

    def __init__(self, config):
        self.config = config
        self.token = Path(config['tokenFile']).read_text(encoding='utf-8').strip()
        if not self.token:
            raise ValueError('Empty service token')
        self.db = sqlite3.connect(config['database'], check_same_thread=False)
        self.db.enable_load_extension(True)
        sqlite_vec.load(self.db)
        self.db.enable_load_extension(False)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('CREATE TABLE IF NOT EXISTS vectors(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, model TEXT NOT NULL, embedding BLOB)')
        if 'text_hash' not in {row[1] for row in self.db.execute('PRAGMA table_info(vectors)')}:
            self.db.execute("ALTER TABLE vectors ADD COLUMN text_hash TEXT NOT NULL DEFAULT ''")
        self.db.commit()
        self.model_version = config['modelSha256'] + ':tags-v1:last:1024'
        self.worker = None
        self.worker_port = None
        self.worker_token = uuid.uuid4().hex
        self.pending = 0
        self.active = 0
        self.last_active = time.monotonic()
        self.last_unload = None
        self.failure = None
        self.telemetry = {'available': False}
        self.samples = deque()
        self.pressure_detector = _pressure_module.Pressure(config)
        self.high_since = None
        self.loading = False
        self.pressure_observed = False
        self.lock = threading.RLock()
        self.count_lock = threading.Lock()
        self.stopping = threading.Event()
        self.nvml = None
        self.monitor = threading.Thread(target=self._monitor, daemon=True)
        try:
            import pynvml
            pynvml.nvmlInit()
            self.nvml = pynvml
            self.gpu = pynvml.nvmlDeviceGetHandleByIndex(config.get('gpu', 0))
        except Exception as error:
            print(json.dumps({'event': 'gpu_monitor_unavailable', 'error': type(error).__name__}), flush=True)
        self.monitor.start()

    def status(self):
        with self.count_lock:
            return {'model': 'Qwen3-Embedding-0.6B Q5_K_M', 'version': self.model_version,
                    'loaded': self.worker is not None and self.worker.poll() is None and not self.loading,
                    'loading': self.loading,
                    'queue': self.pending, 'active': self.active, 'lastUnloadReason': self.last_unload,
                    'error': self.failure, 'gpu': self.telemetry}

    def _load(self):
        if self.worker is not None and self.worker.poll() is None:
            return
        model = Path(self.config['model'])
        digest = hashlib.file_digest(model.open('rb'), 'sha256').hexdigest()
        if digest != self.config['modelSha256']:
            raise ValueError('MODEL_HASH_MISMATCH')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.worker_port = sock.getsockname()[1]
        env = {key: value for key, value in os.environ.items()
               if not any(word in key.upper() for word in ('KEY', 'TOKEN', 'SECRET', 'PASSWORD'))}
        args = [self.config['llamaServer'], '-m', str(model), '--embedding', '--pooling', 'last',
                '-ngl', '99', '-c', str(self.config.get('context', 2048)), '--host', '127.0.0.1',
                '--port', str(self.worker_port), '--api-key', self.worker_token]
        self.loading = True
        self.worker = subprocess.Popen(args, env=env, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        deadline = time.monotonic() + self.config.get('loadTimeoutSeconds', 60)
        while time.monotonic() < deadline and not self.stopping.is_set():
            if self.worker.poll() is not None:
                raise RuntimeError('MODEL_PROCESS_EXITED')
            try:
                self._http('/health', None, 2)
                self.samples.clear()
                self.pressure_detector.reset()
                self.high_since = None
                self.pressure_observed = False
                self.loading = False
                print(json.dumps({'event': 'model_loaded', 'pid': self.worker.pid}), flush=True)
                return
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                self.stopping.wait(0.1)
        self._unload('load_timeout')
        raise TimeoutError('MODEL_LOAD_TIMEOUT')

    def _http(self, path, value, timeout=90):
        data = None if value is None else json.dumps(value).encode()
        request = urllib.request.Request(f'http://127.0.0.1:{self.worker_port}{path}', data=data,
            headers={'authorization': f'Bearer {self.worker_token}', 'content-type': 'application/json'})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.load(response)

    def _embed(self, text, query=False):
        self._load()
        if query:
            text = 'Instruct: Retrieve personal episodic memories whose index tags are relevant to the query.\nQuery: ' + text
        result = self._http('/v1/embeddings', {'input': text, 'encoding_format': 'float'})
        vector = result['data'][0]['embedding']
        if len(vector) != 1024 or not all(isinstance(value, (int, float)) for value in vector):
            raise ValueError('EMBEDDING_DIMENSION_INVALID')
        import math
        if not all(math.isfinite(value) for value in vector):
            raise ValueError('EMBEDDING_NONFINITE')
        norm = math.sqrt(sum(value * value for value in vector))
        if norm == 0:
            raise ValueError('EMBEDDING_ZERO')
        return sqlite_vec.serialize_float32([value / norm for value in vector])

    @contextlib.contextmanager
    def work(self):
        with self.count_lock:
            self.pending += 1
        try:
            with self.lock:
                if self.stopping.is_set():
                    raise RuntimeError('SERVICE_STOPPING')
                with self.count_lock:
                    self.active += 1
                try:
                    yield
                    self.failure = None
                except Exception as error:
                    self.failure = type(error).__name__
                    raise
                finally:
                    self.loading = False
                    with self.count_lock:
                        self.active -= 1
                        self.last_active = time.monotonic()
        finally:
            with self.count_lock:
                self.pending -= 1

    def index(self, value):
        identity, revision = value['id'], value['revision']
        if not isinstance(identity, str) or not isinstance(revision, int) or revision < 1:
            raise ValueError('INVALID_INDEX_ID')
        with self.work():
            old = self.db.execute('SELECT revision,model,embedding,text_hash FROM vectors WHERE id=?', (identity,)).fetchone()
            if old and old[0] >= revision and old[1] == self.model_version:
                return {'ok': True, 'revision': old[0]}
            operation = value['operation']
            if operation not in ('delete', 'upsert'):
                raise ValueError('INVALID_INDEX_OPERATION')
            text_hash = hashlib.sha256(value['text'].encode()).hexdigest()
            embedding = None
            if operation == 'upsert':
                embedding = old[2] if old and old[1] == self.model_version and old[3] == text_hash and old[2] is not None else self._embed(value['text'])
            self.db.execute('INSERT INTO vectors(id,revision,model,embedding,text_hash) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,model=excluded.model,embedding=excluded.embedding,text_hash=excluded.text_hash',
                            (identity, revision, self.model_version, embedding, text_hash))
            self.db.commit()
            return {'ok': True, 'revision': revision}

    def search(self, value):
        if not isinstance(value['query'], str) or len(value['query']) > 1000:
            raise ValueError('INVALID_QUERY')
        with self.work():
            if not value['candidates']:
                return {'results': []}
            embedding = self._embed(value['query'], query=True)
            # Filter permission candidates and current revisions before ranking or LIMIT.
            rows = self.db.execute('''SELECT v.id,v.revision FROM vectors v JOIN json_each(?) c
                ON v.id=json_extract(c.value,'$.id') AND v.revision=json_extract(c.value,'$.revision')
                WHERE v.model=? AND v.embedding IS NOT NULL AND v.id NOT IN (SELECT value FROM json_each(?))
                ORDER BY vec_distance_cosine(v.embedding,?),v.id LIMIT 3''',
                (json.dumps(value['candidates']), self.model_version, json.dumps(value.get('exclude', [])), embedding)).fetchall()
            return {'results': [{'id': row[0], 'revision': row[1]} for row in rows]}

    def _unload(self, reason):
        worker = self.worker
        if worker is None:
            return
        worker.terminate()
        try:
            worker.wait(timeout=10)
        except subprocess.TimeoutExpired:
            worker.kill()
            worker.wait(timeout=10)
        self.worker = None
        self.pressure_observed = False
        self.last_unload = reason
        print(json.dumps({'event': 'model_unloaded', 'reason': reason}), flush=True)

    def _monitor(self):
        while not self.stopping.wait(1):
            now = time.monotonic()
            pressure = False
            if self.nvml:
                try:
                    memory = self.nvml.nvmlDeviceGetMemoryInfo(self.gpu)
                    utilization = self.nvml.nvmlDeviceGetUtilizationRates(self.gpu).gpu
                    self.telemetry = {'available': True, 'usedMiB': memory.used // 1048576,
                                      'totalMiB': memory.total // 1048576, 'utilization': utilization}
                    if self.worker and not self.loading:
                        pressure = self.pressure_detector.observe(now, memory.used, memory.total, utilization, self.active != 0)
                        self.pressure_observed = self.pressure_observed or pressure
                except Exception as error:
                    self.telemetry = {'available': False, 'error': type(error).__name__}
            with self.count_lock:
                idle = self.pending == 0 and self.active == 0
            if idle and self.worker and (self.pressure_observed or now - self.last_active >= self.config.get('idleSeconds', 300)):
                with self.lock:
                    with self.count_lock:
                        still_idle = self.pending == 0 and self.active == 0
                    if still_idle:
                        self._unload('gpu_pressure' if self.pressure_observed else 'idle_timeout')

    def close(self):
        self.stopping.set()
        self.monitor.join(timeout=5)
        with self.lock:
            self._unload('shutdown')
            self.db.close()
        if self.nvml:
            self.nvml.nvmlShutdown()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    config = json.loads(Path(parser.parse_args().config).read_text(encoding='utf-8-sig'))
    service = VectorService(config)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            # Paths and status only; prompts, credentials and account IDs are never logged.
            print(json.dumps({'http': self.command, 'path': self.path.split('?')[0]}), flush=True)

        def handle_request(self):
            if not hmac.compare_digest(self.headers.get('authorization', ''), 'Bearer ' + service.token):
                self.send_response(403); self.end_headers(); return
            try:
                if self.command == 'POST' and self.path == '/shutdown':
                    result = {'ok': True}
                    threading.Thread(target=server.shutdown, daemon=True).start()
                elif self.command == 'GET' and self.path in ('/status', '/health'):
                    result = service.status()
                elif self.command == 'POST' and self.path in ('/index', '/search'):
                    length = int(self.headers.get('content-length', '0'))
                    if not 0 < length <= 4 * 1024 * 1024:
                        raise ValueError('BODY_LIMIT')
                    value = json.loads(self.rfile.read(length))
                    result = service.index(value) if self.path == '/index' else service.search(value)
                else:
                    self.send_response(404); self.end_headers(); return
                encoded = json.dumps(result).encode()
                self.send_response(200)
            except Exception as error:
                encoded = json.dumps({'error': type(error).__name__, 'operation': self.path}).encode()
                self.send_response(503)
                print(json.dumps({'event': 'operation_failed', 'operation': self.path, 'error': str(error)[:200]}), flush=True)
            self.send_header('content-type', 'application/json')
            self.send_header('content-length', str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        do_GET = handle_request
        do_POST = handle_request

    server = ThreadingHTTPServer(('127.0.0.1', config.get('port', 31882)), Handler)
    def stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print(json.dumps({'event': 'vector_api_ready', 'port': server.server_port}), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        server.server_close()
        service.close()


if __name__ == '__main__':
    main()
