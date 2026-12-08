"""Authenticated local speech service with GPU, RAM and unloaded residency."""
import argparse
from dataclasses import dataclass, field
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import queue
import subprocess
import sys
import tempfile
import threading
import time

import psutil

spec = importlib.util.spec_from_file_location('gpu_pressure', Path(__file__).parent / 'gpu_pressure.py')
if not spec.origin or not Path(spec.origin).is_file():
    spec = importlib.util.spec_from_file_location('gpu_pressure', Path(__file__).parent.parent / 'gpu' / 'gpu_pressure.py')
pressure_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pressure_module)


class TtsError(Exception):
    """A failed synthesis has no platform delivery effect."""
    def __init__(self, code, status=503):
        self.code, self.status = code, status
        super().__init__(code)


@dataclass
class Job:
    identity: str
    text: str
    inference: dict
    deadline: float
    pressure_deadline: float | None = None
    done: threading.Event = field(default_factory=threading.Event)
    cancelled: threading.Event = field(default_factory=threading.Event)
    result: bytes | None = None
    error: TtsError | None = None


class Worker:
    """The supervisor owns the native process and confirms its exit on cancellation or failure."""
    def __init__(self, config):
        self.config = config
        self.process = None
        self.reader = None
        self.output = queue.Queue()

    def stop(self):
        process = self.process
        if process:
            process.terminate()
            try:
                process.wait(timeout=self.config['stopTimeoutSeconds'])
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=self.config['stopTimeoutSeconds'])
            process.stdin.close()
            process.stdout.close()
            self.reader.join(timeout=self.config['stopTimeoutSeconds'])
            if self.reader.is_alive():
                raise TtsError('TTS_WORKER_STOP_UNKNOWN')
        self.process = self.reader = None

    def read(self, job):
        while True:
            if job.cancelled.is_set():
                raise TtsError('TTS_CANCELLED', 409)
            if time.monotonic() >= job.deadline:
                raise TtsError('TTS_TIMEOUT', 504)
            try:
                value = self.output.get(timeout=min(.1, max(.001, job.deadline-time.monotonic())))
            except queue.Empty:
                continue
            if value is None:
                raise TtsError('TTS_WORKER_EXITED')
            if 'error' in value:
                raise TtsError(value['error'])
            return value

    def command(self, request, job):
        if not self.process:
            self.output = queue.Queue()
            self.process = subprocess.Popen([sys.executable, '-X', 'utf8', str(Path(__file__).with_name('worker.py')), self.config['configFile']],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None, text=True, encoding='utf-8',
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)
            process, output = self.process, self.output
            def read():
                try:
                    for line in process.stdout:
                        try:
                            output.put(json.loads(line))
                        except ValueError:
                            output.put({'error': 'TTS_WORKER_PROTOCOL'})
                finally:
                    output.put(None)
            self.reader = threading.Thread(target=read, daemon=True)
            self.reader.start()
            if self.read(job) != {'ready': True}:
                raise TtsError('TTS_WORKER_PROTOCOL')
        self.process.stdin.write(json.dumps(request, ensure_ascii=False)+'\n')
        self.process.stdin.flush()
        return self.read(job)['result']


class Engine:
    """One condition owns admission, the frozen drain cohort and residency transitions."""
    def __init__(self, config, telemetry=None, worker=None):
        self.config = config
        self.condition = threading.Condition(threading.RLock())
        self.jobs = []
        self.active = None
        self.stopping = False
        self.residency = 'unloaded'
        self.transition = None
        self.pressure = False
        self.drain = None
        self.gpu = {'available': False}
        self.ram = {}
        self.native = {}
        self.error = None
        self.reason = None
        self.last_active = time.monotonic()
        self.detector = pressure_module.Pressure(config)
        self.worker = worker or Worker(config)
        self.nvml = None
        if telemetry:
            self.telemetry = telemetry
        else:
            try:
                import pynvml
                pynvml.nvmlInit()
                handle = pynvml.nvmlDeviceGetHandleByIndex(config['gpu'])
                self.nvml = pynvml
                def sample():
                    memory = pynvml.nvmlDeviceGetMemoryInfo(handle)
                    utilization = pynvml.nvmlDeviceGetUtilizationRates(handle).gpu
                    return memory.used, memory.total, utilization, psutil.virtual_memory()
                self.telemetry = sample
            except Exception as error:
                print(json.dumps({'event':'gpu_monitor_unavailable','error':type(error).__name__}), flush=True)
                self.telemetry = None
        self.sample()
        self.processor = threading.Thread(target=self.process, daemon=True)
        self.monitor = threading.Thread(target=self.watch, daemon=True)
        self.processor.start()
        self.monitor.start()

    def sample(self):
        with self.condition:
            now = time.monotonic()
            try:
                if not self.telemetry:
                    raise RuntimeError('GPU telemetry unavailable')
                used, total, utilization, ram = self.telemetry()
                self.gpu = {'available':True,'usedMiB':used//1048576,'totalMiB':total//1048576,'utilization':utilization}
                self.ram = {'usedRatio':ram.percent/100,'availableBytes':ram.available,'totalBytes':ram.total}
                pressure = self.detector.observe(now, used, total, utilization, self.active is not None or self.transition == 'loading')
                if (pressure or self.memory_pressure()) and self.drain is None and self.residency == 'gpu':
                    self.drain = {job.identity for job in self.jobs}
                    if self.active:
                        self.drain.add(self.active.identity)
                self.pressure = pressure
            except Exception as error:
                self.gpu = {'available':False,'error':type(error).__name__}
                self.pressure = True
            for job in list(self.jobs):
                if not self.gpu['available']:
                    job.error = TtsError('TTS_GPU_MONITOR_UNAVAILABLE')
                    self.jobs.remove(job)
                    job.done.set()
                    continue
                eligible = self.residency == 'gpu' and self.drain is not None and job.identity in self.drain
                if self.pressure and not eligible:
                    if job.pressure_deadline is None:
                        job.pressure_deadline = now + self.config['pressureWaitSeconds']
                    if now >= job.pressure_deadline:
                        job.error = TtsError('TTS_GPU_PRESSURE')
                        self.jobs.remove(job)
                        job.done.set()
                if now >= job.deadline and not job.done.is_set():
                    job.error = TtsError('TTS_TIMEOUT',504)
                    self.jobs.remove(job)
                    job.done.set()
            self.condition.notify_all()

    def watch(self):
        while True:
            with self.condition:
                if self.stopping:
                    return
                self.condition.wait(timeout=self.config['monitorSeconds'])
                if self.stopping:
                    return
            self.sample()

    def memory_pressure(self, additional=0):
        return (not self.ram or self.ram['availableBytes'] - additional < self.config['minimumAvailableGiB'] * 2**30
                or self.ram['usedRatio'] + additional / max(1,self.ram['totalBytes']) >= self.config['ramPressureRatio'])

    def reserve(self, identity, text, inference):
        with self.condition:
            if self.stopping:
                raise TtsError('TTS_STOPPING')
            if not self.gpu['available']:
                raise TtsError('TTS_GPU_MONITOR_UNAVAILABLE')
            if len(self.jobs) + int(self.active is not None) >= self.config['queueLimit']:
                raise TtsError('TTS_QUEUE_FULL',429)
            if any(job.identity == identity for job in self.jobs) or self.active and self.active.identity == identity:
                raise TtsError('TTS_REQUEST_CONFLICT',409)
            now = time.monotonic()
            job = Job(identity,text,inference,now+self.config['requestTimeoutSeconds'],
                      now+self.config['pressureWaitSeconds'] if self.pressure else None)
            self.jobs.append(job)
            self.condition.notify_all()
            return job

    def cancel(self, identity):
        with self.condition:
            selected = []
            for job in [*self.jobs, *([self.active] if self.active else [])]:
                if job.identity == identity:
                    selected.append(job)
                    job.cancelled.set()
                    if job is not self.active:
                        self.jobs.remove(job)
                        job.error = TtsError('TTS_CANCELLED',409)
                        job.done.set()
            self.condition.notify_all()
            return selected

    def evict(self, reason):
        control = Job('residency','',{},time.monotonic()+self.config['requestTimeoutSeconds'])
        try:
            cached = self.native.get('weight_cache_bytes',0)
            additional = max(0,int(self.config['cacheBudgetGiB']*2**30)-cached)
            if self.residency == 'gpu' and not self.memory_pressure(additional):
                self.transition = 'suspending'
                self.native = self.worker.command({'command':'suspend'}, control)
                self.residency = 'ram'
            else:
                self.worker.stop()
                self.native = {}
                self.residency = 'unloaded'
            self.reason = reason
            self.drain = None
            self.detector.reset()
        except Exception as error:
            self.worker.stop()
            self.residency = 'unloaded'
            self.native = {}
            self.error = error.code if isinstance(error,TtsError) else 'TTS_EVICTION_FAILED'
        finally:
            self.transition = None

    def process(self):
        try:
            while True:
                with self.condition:
                    if self.stopping:
                        return
                    drained = self.drain is not None and not any(job.identity in self.drain for job in self.jobs)
                    idle = not self.jobs and time.monotonic()-self.last_active >= self.config['idleSeconds']
                    if self.residency == 'ram' and self.memory_pressure() or self.residency == 'gpu' and (drained or idle or not self.jobs and self.memory_pressure()):
                        action = 'ram_pressure' if self.memory_pressure() else 'gpu_pressure' if drained else 'idle_timeout'
                        job = None
                    elif self.jobs:
                        candidate = self.jobs[0]
                        eligible = self.residency == 'gpu' and self.drain is not None and candidate.identity in self.drain
                        if self.pressure and not eligible:
                            self.condition.wait(timeout=self.config['monitorSeconds'])
                            continue
                        job = self.jobs.pop(0)
                        self.active = job
                        action = None
                    else:
                        self.condition.wait(timeout=self.config['monitorSeconds'])
                        continue
                if action:
                    self.evict(action)
                    continue
                try:
                    if job.cancelled.is_set() or time.monotonic() >= job.deadline:
                        raise TtsError('TTS_CANCELLED' if job.cancelled.is_set() else 'TTS_TIMEOUT',409)
                    if self.residency != 'gpu':
                        self.sample()
                        if self.pressure:
                            with self.condition:
                                self.active = None
                                self.jobs.insert(0,job)
                                self.condition.notify_all()
                            continue
                        self.transition = 'loading'
                        self.native = self.worker.command({'command':'load'},job)
                        self.residency = 'gpu'
                        self.transition = None
                        self.detector.reset()
                    with tempfile.TemporaryDirectory(prefix='speech-',dir=self.config['temporaryDirectory']) as temporary:
                        path = str(Path(temporary)/'audio.wav')
                        self.native = self.worker.command({'command':'synthesize','text':job.text,'inference':job.inference,'path':path},job)
                        if Path(path).stat().st_size > self.config['maximumAudioBytes']:
                            raise TtsError('TTS_AUDIO_TOO_LARGE',413)
                        job.result = Path(path).read_bytes()
                    self.error = None
                except Exception as error:
                    self.error = error.code if isinstance(error,TtsError) else 'TTS_INFERENCE_FAILED'
                    job.error = error if isinstance(error,TtsError) else TtsError(self.error)
                    self.worker.stop()
                    self.residency, self.native, self.drain = 'unloaded', {}, None
                finally:
                    with self.condition:
                        # A pressure race may have returned the unstarted job to the queue.
                        if job not in self.jobs:
                            job.done.set()
                        self.active = None
                        self.transition = None
                        self.last_active = time.monotonic()
                        self.condition.notify_all()
        finally:
            self.worker.stop()
            self.residency, self.native = 'unloaded', {}

    def status(self):
        with self.condition:
            return {'version':self.config['modelSha256'],'model':'Higgs Audio v3 Q4_K_M','language':'ja',
                'residency':self.residency,'state':self.transition or 'pressure' if self.pressure else self.transition or self.residency,
                'loaded':self.residency=='gpu','loading':self.transition=='loading','queue':len(self.jobs),'active':int(self.active is not None),
                'waiting':sum(self.pressure and not (self.drain is not None and job.identity in self.drain) for job in self.jobs),
                'draining':len(self.drain or []),'gpu':self.gpu,'ram':self.ram,'cache':self.native,
                'lastUnloadReason':self.reason,'error':self.error}

    def close(self):
        with self.condition:
            self.stopping = True
            for job in self.jobs:
                job.error = TtsError('TTS_STOPPING')
                job.done.set()
            self.jobs.clear()
            if self.active:
                self.active.cancelled.set()
            self.condition.notify_all()
        self.processor.join()
        self.monitor.join()
        if self.nvml:
            self.nvml.nvmlShutdown()


def validate_request(value):
    if not isinstance(value,dict) or set(value) != {'requestId','text','inference'}:
        raise TtsError('TTS_REQUEST_INVALID',400)
    if not isinstance(value['requestId'],str) or not value['requestId'] or not isinstance(value['text'],str) or not value['text'].strip():
        raise TtsError('TTS_REQUEST_INVALID',400)
    options = value['inference']
    expected = {'temperature','top_k','top_p','max_tokens','do_sample','seed'}
    if not isinstance(options,dict) or set(options) != expected:
        raise TtsError('TTS_INFERENCE_INVALID',400)
    for key, low, high, integer in [('temperature',0,2,False),('top_k',0,2147483647,True),('top_p',0,1,False),('max_tokens',1,8192,True),('seed',-1,4294967295,True)]:
        item = options[key]
        if isinstance(item,bool) or not isinstance(item,(int,float)) or not low <= item <= high or integer and not isinstance(item,int):
            raise TtsError('TTS_INFERENCE_INVALID',400)
    if not isinstance(options['do_sample'],bool):
        raise TtsError('TTS_INFERENCE_INVALID',400)
    return value


def serve(config):
    engine = Engine(config)
    token = Path(config['tokenFile']).read_text(encoding='utf-8').strip()
    if not token:
        engine.close()
        raise ValueError('TTS credential is empty')
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_args):
            pass

        def reply(self,status,value,audio=False):
            data = value if audio else json.dumps(value).encode()
            self.send_response(status)
            self.send_header('Content-Type','audio/wav' if audio else 'application/json')
            self.send_header('Content-Length',str(len(data)))
            self.send_header('Cache-Control','no-store')
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError,ConnectionResetError):
                pass  # The operation is settled even when the caller disconnects after completion.

        def authorized(self):
            if hmac.compare_digest(self.headers.get('Authorization',''),'Bearer '+token):
                return True
            self.reply(401,{'error':'TTS_UNAUTHORIZED'})
            return False

        def do_GET(self):
            if self.authorized():
                self.reply(200,engine.status()) if self.path == '/status' else self.reply(404,{'error':'TTS_NOT_FOUND'})

        def do_POST(self):
            if not self.authorized():
                return
            try:
                if self.path == '/shutdown':
                    self.reply(200,{'ok':True})
                    threading.Thread(target=server.shutdown,daemon=True).start()
                    return
                length = int(self.headers.get('Content-Length','0'))
                if not 0 < length <= config['maximumRequestBytes']:
                    raise TtsError('TTS_REQUEST_TOO_LARGE',413)
                value = json.loads(self.rfile.read(length))
                if self.path == '/v1/audio/speech/cancel':
                    if not isinstance(value,dict) or set(value) != {'requestId'} or not isinstance(value['requestId'],str):
                        raise TtsError('TTS_REQUEST_INVALID',400)
                    for cancelled in engine.cancel(value['requestId']):
                        cancelled.done.wait()
                    self.reply(200,{'ok':True})
                    return
                if self.path != '/v1/audio/speech':
                    raise TtsError('TTS_NOT_FOUND',404)
                value = validate_request(value)
                job = engine.reserve(value['requestId'],value['text'],value['inference'])
                job.done.wait()
                if job.error:
                    raise job.error
                self.reply(200,job.result,audio=True)
            except (ValueError,TypeError):
                self.reply(400,{'error':'TTS_REQUEST_INVALID'})
            except TtsError as error:
                self.reply(error.status,{'error':error.code})
    server = ThreadingHTTPServer(('127.0.0.1',config['port']),Handler)
    if config.get('readyFile'):
        Path(config['readyFile']).write_text(json.dumps({'port':server.server_port}))
    print(json.dumps({'event':'ready','port':server.server_port}),flush=True)
    try:
        server.serve_forever()
    finally:
        engine.close()
        server.server_close()


def read_config(path):
    config = json.loads(Path(path).read_text(encoding='utf-8-sig'))
    defaults = {'gpu':0,'port':31885,'idleSeconds':300,'cacheBudgetGiB':3,'ramPressureRatio':.9,
        'minimumAvailableGiB':4,'pressureWaitSeconds':20,'queueLimit':32,'requestTimeoutSeconds':120,
        'stopTimeoutSeconds':10,'monitorSeconds':1,'pressureGrowthMiB':512,'pressureGrowthSeconds':3,
        'pressureMemoryRatio':.9,'pressureUtilization':90,'pressureUtilizationSeconds':5,
        'maximumAudioBytes':16777216,'maximumRequestBytes':65536}
    config = {**defaults,**config,'configFile':str(Path(path).resolve())}
    for key in defaults:
        if not isinstance(config[key],(int,float)) or isinstance(config[key],bool) or config[key] < 0:
            raise ValueError('Invalid TTS setting: '+key)
    for key in ('idleSeconds','pressureWaitSeconds','queueLimit','requestTimeoutSeconds','stopTimeoutSeconds','monitorSeconds','maximumAudioBytes','maximumRequestBytes'):
        if config[key] <= 0:
            raise ValueError('TTS setting must be positive: '+key)
    if not 0 < config['ramPressureRatio'] <= 1 or not 0 < config['pressureMemoryRatio'] <= 1 or not 0 <= config['port'] <= 65535:
        raise ValueError('Invalid TTS pressure ratio or port')
    for key in ('library','model','referenceAudio','referenceCache','tokenFile','temporaryDirectory','cudaDirectory','tokenCacheDirectory'):
        if not Path(config[key]).is_absolute():
            raise ValueError('TTS paths must be absolute: '+key)
    Path(config['temporaryDirectory']).mkdir(parents=True,exist_ok=True)
    return config


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--config',required=True)
    serve(read_config(parser.parse_args().config))
