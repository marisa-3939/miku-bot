"""Authenticated local Laya judgment service with GPU, RAM and unloaded residency."""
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
import threading
import time
import math
import uuid

import psutil

spec = importlib.util.spec_from_file_location('gpu_pressure', Path(__file__).parent / 'gpu_pressure.py')
if not spec.origin or not Path(spec.origin).is_file():
    spec = importlib.util.spec_from_file_location('gpu_pressure', Path(__file__).parent.parent / 'gpu' / 'gpu_pressure.py')
pressure_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pressure_module)


class LayaError(Exception):
    """A failed judgment has no platform delivery effect."""
    def __init__(self, code, status=503):
        self.code, self.status = code, status
        super().__init__(code)


@dataclass
class Job:
    identity: str
    input: dict
    deadline: float
    pressure_deadline: float | None = None
    admitted: float = field(default_factory=time.monotonic)
    done: threading.Event = field(default_factory=threading.Event)
    cancelled: threading.Event = field(default_factory=threading.Event)
    result: dict | None = None
    error: LayaError | None = None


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
                raise LayaError('LAYA_WORKER_STOP_UNKNOWN')
        self.process = self.reader = None

    def read(self, job):
        while True:
            if job.cancelled.is_set():
                raise LayaError('LAYA_CANCELLED', 409)
            if time.monotonic() >= job.deadline:
                raise LayaError('LAYA_TIMEOUT', 504)
            try:
                value = self.output.get(timeout=min(.1, max(.001, job.deadline-time.monotonic())))
            except queue.Empty:
                continue
            if value is None:
                raise LayaError('LAYA_WORKER_EXITED')
            if 'error' in value:
                raise LayaError(value['error'])
            return value

    def command(self, request, job):
        if not self.process:
            self.output = queue.Queue()
            self.process = subprocess.Popen([sys.executable, '-X', 'utf8', self.config.get('workerScript', str(Path(__file__).with_name('worker.py'))), '--model', self.config['model'], '--device', f"cuda:{self.config['gpu']}"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None, text=True, encoding='utf-8',
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == 'win32' else 0)
            process, output = self.process, self.output
            def read():
                try:
                    for line in process.stdout:
                        try:
                            output.put(json.loads(line))
                        except ValueError:
                            output.put({'error': 'LAYA_WORKER_PROTOCOL'})
                finally:
                    output.put(None)
            self.reader = threading.Thread(target=read, daemon=True)
            self.reader.start()
            if self.read(job) != {'ready': True}:
                raise LayaError('LAYA_WORKER_PROTOCOL')
        self.process.stdin.write(json.dumps(request, ensure_ascii=False)+'\n')
        self.process.stdin.flush()
        return self.read(job)['result']


class Engine:
    """One condition owns admission, the frozen drain cohort and residency transitions."""
    def __init__(self, config, telemetry=None, worker=None):
        self.config = config
        self.token = Path(config['tokenFile']).read_text(encoding='utf-8').strip()
        if len(self.token)<32 or '\n' in self.token or '\r' in self.token:
            raise ValueError('LAYA_CREDENTIAL_INVALID')
        self.condition = threading.Condition(threading.RLock())
        self.jobs = []
        self.cancelled_ids = {}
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
        self.last_ms = None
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
                if self.error == 'LAYA_GPU_MONITOR_UNAVAILABLE':
                    self.error = None
            except Exception as error:
                self.gpu = {'available':False,'error':type(error).__name__}
                self.ram = {}
                self.error = 'LAYA_GPU_MONITOR_UNAVAILABLE'
                self.pressure = True
            for job in list(self.jobs):
                if not self.gpu['available']:
                    job.error = LayaError('LAYA_GPU_MONITOR_UNAVAILABLE')
                    self.jobs.remove(job)
                    job.done.set()
                    continue
                eligible = self.residency == 'gpu' and self.drain is not None and job.identity in self.drain
                if self.pressure and not eligible:
                    if job.pressure_deadline is None:
                        job.pressure_deadline = now + self.config['pressureWaitSeconds']
                    if now >= job.pressure_deadline:
                        job.error = LayaError('LAYA_GPU_PRESSURE')
                        self.jobs.remove(job)
                        job.done.set()
                if now >= job.deadline and not job.done.is_set():
                    job.error = LayaError('LAYA_TIMEOUT',504)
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

    def prune_cancellations(self):
        now=time.monotonic()
        self.cancelled_ids={key:deadline for key,deadline in self.cancelled_ids.items() if deadline>now}

    def reserve(self, identity, input):
        with self.condition:
            self.prune_cancellations()
            if identity in self.cancelled_ids:
                raise LayaError('LAYA_CANCELLED',409)
            if self.stopping:
                raise LayaError('LAYA_STOPPING')
            if self.residency == 'unknown':
                raise LayaError('LAYA_WORKER_STOP_UNKNOWN')
            if not self.gpu['available']:
                raise LayaError('LAYA_GPU_MONITOR_UNAVAILABLE')
            if len(self.jobs) + int(self.active is not None) >= self.config['queueLimit']:
                raise LayaError('LAYA_QUEUE_FULL',429)
            if any(job.identity == identity for job in self.jobs) or self.active and self.active.identity == identity:
                raise LayaError('LAYA_REQUEST_CONFLICT',409)
            now = time.monotonic()
            job = Job(identity,input,now+self.config['requestTimeoutSeconds'],
                      now+self.config['pressureWaitSeconds'] if self.pressure else None)
            self.jobs.append(job)
            self.condition.notify_all()
            return job

    def cancel(self, identity):
        with self.condition:
            self.prune_cancellations()
            if identity not in self.cancelled_ids and len(self.cancelled_ids)>=4096:
                raise LayaError('LAYA_CANCELLATION_CAPACITY',429)
            # A cancellation can overtake the original HTTP request before admission.
            self.cancelled_ids[identity]=time.monotonic()+self.config['requestTimeoutSeconds']+30
            selected = []
            for job in [*self.jobs, *([self.active] if self.active else [])]:
                if job.identity == identity:
                    selected.append(job)
                    job.cancelled.set()
                    if job is not self.active:
                        self.jobs.remove(job)
                        job.error = LayaError('LAYA_CANCELLED',409)
                        job.done.set()
            self.condition.notify_all()
            return selected

    def stop_worker(self):
        try:
            self.worker.stop()
        except Exception as error:
            self.error = 'LAYA_WORKER_STOP_UNKNOWN'
            self.residency = 'unknown'
            raise LayaError(self.error) from error
        self.residency = 'unloaded'
        self.native = {}

    def evict(self, reason):
        control = Job('residency',{},time.monotonic()+self.config['requestTimeoutSeconds'])
        try:
            cached = self.native.get('weight_cache_bytes',0)
            additional = max(0,self.native.get('model_bytes',0)-cached)
            if self.residency == 'gpu' and self.native.get('model_bytes',0) <= self.config['cacheBudgetGiB']*2**30 and not self.memory_pressure(additional):
                self.transition = 'suspending'
                self.native = self.worker.command({'command':'suspend'}, control)
                self.residency = 'ram'
            else:
                self.stop_worker()
                self.native = {}
                self.residency = 'unloaded'
            self.reason = reason
            self.drain = None
            self.detector.reset()
        except Exception as error:
            try:
                self.stop_worker()
            except LayaError:
                pass
            if self.residency != 'unknown':
                self.error = error.code if isinstance(error,LayaError) else 'LAYA_EVICTION_FAILED'
            print(json.dumps({'event':'laya_eviction_failed','error':self.error}),flush=True)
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
                        raise LayaError('LAYA_CANCELLED' if job.cancelled.is_set() else 'LAYA_TIMEOUT',409)
                    timing = {'queueMs': (time.monotonic()-job.admitted)*1000, 'coldLoadMs': 0, 'restoreMs': 0}
                    if self.residency != 'gpu':
                        self.sample()
                        if self.pressure:
                            with self.condition:
                                self.active = None
                                self.jobs.insert(0,job)
                                self.condition.notify_all()
                            continue
                        prior = self.residency
                        self.transition = 'loading'
                        started = time.monotonic()
                        self.native = self.worker.command({'command':'load'},job)
                        timing['restoreMs' if prior == 'ram' else 'coldLoadMs'] = (time.monotonic()-started)*1000
                        self.residency = 'gpu'
                        self.transition = None
                        self.detector.reset()
                    result = self.worker.command({'command':'judge','input':job.input},job)
                    validate_result(result)
                    timing.update(result['evidence'].get('timings',{}))
                    timing['totalMs'] = (time.monotonic()-job.admitted)*1000
                    result['evidence']['timings'] = timing
                    self.last_ms = timing['totalMs']
                    job.result = result
                    self.error = None
                except Exception as error:
                    self.error = error.code if isinstance(error,LayaError) else 'LAYA_INFERENCE_FAILED'
                    job.error = error if isinstance(error,LayaError) else LayaError(self.error)
                    try:
                        self.stop_worker()
                    except LayaError as cleanup:
                        job.error = cleanup
                    self.drain = None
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
            self.stop_worker()
            self.residency, self.native = 'unloaded', {}

    def status(self):
        with self.condition:
            return {'version':self.config['modelSha256'],'model':'laya-multilingual','device':f"cuda:{self.config['gpu']}",'lastMilliseconds':self.last_ms,
                'residency':self.residency,'state':self.transition or ('fault' if self.error else 'pressure' if self.pressure else self.residency),
                'loaded':self.residency=='gpu','loading':self.transition=='loading','queue':len(self.jobs),'active':int(self.active is not None),
                'waiting':sum(self.pressure and not (self.drain is not None and job.identity in self.drain) for job in self.jobs),
                'draining':len(self.drain or []),'pressureObserved':self.pressure,'gpu':self.gpu,'ram':self.ram,'cache':self.native,
                'lastUnloadReason':self.reason,'error':self.error}

    def close(self):
        with self.condition:
            self.stopping = True
            for job in self.jobs:
                job.error = LayaError('LAYA_STOPPING')
                job.done.set()
            self.jobs.clear()
            if self.active:
                self.active.cancelled.set()
            self.condition.notify_all()
        self.processor.join()
        self.monitor.join()
        if self.nvml:
            self.nvml.nvmlShutdown()


def validate_result(value):
    if not isinstance(value,dict) or not isinstance(value.get('evidence'),dict):
        raise LayaError('LAYA_RESULT_INVALID')
    for key, expected in [('quality',{'meaningless','junk','advertisement','chat','important'}),('intent',{'no','maybe','yes','important'})]:
        values=value.get(key,{})
        if not isinstance(values,dict) or set(values)!=expected or any(type(v) not in (float,int) or not math.isfinite(v) or not 0<=v<=1 for v in values.values()) or abs(sum(values.values())-1)>.002:
            raise LayaError('LAYA_RESULT_INVALID')
    if type(value.get('quietMs')) is not int or not 0<=value['quietMs']<=5000:
        raise LayaError('LAYA_QUIET_INVALID')


def validate_request(value):
    fields={'instruction','current','history','summary','maxTokens','options'}
    if not isinstance(value,dict) or set(value)-{'requestId'}!=fields:
        raise ValueError('LAYA_INPUT_INVALID')
    if not all(isinstance(value[k],str) for k in ('instruction','current','summary','options')) or not isinstance(value['history'],list) or not all(isinstance(x,str) for x in value['history']) or type(value['maxTokens']) is not int or not 512<=value['maxTokens']<=8192:
        raise ValueError('LAYA_INPUT_INVALID')
    identity=value.get('requestId',uuid.uuid4().hex)
    if not isinstance(identity,str) or not 1<=len(identity)<=128:
        raise ValueError('LAYA_REQUEST_ID_INVALID')
    return identity,{key:value[key] for key in fields}


def run(config):
    engine=Engine(config)
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_args):
            pass
        def reply(self,status,value):
            data=json.dumps(value,ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError,ConnectionResetError):
                pass
        def authorized(self):
            return hmac.compare_digest(self.headers.get('Authorization','').encode('utf-8'),('Bearer '+engine.token).encode('utf-8'))
        def do_GET(self):
            if not self.authorized():
                return self.reply(401,{'error':'AUTH_REQUIRED'})
            self.reply(200,engine.status()) if self.path=='/status' else self.reply(404,{'error':'NOT_FOUND'})
        def do_POST(self):
            if not self.authorized():
                return self.reply(401,{'error':'AUTH_REQUIRED'})
            try:
                self.connection.settimeout(15)
                size=int(self.headers.get('Content-Length','0'))
                if not 0<size<=config['maximumRequestBytes']:
                    raise ValueError('LAYA_REQUEST_SIZE')
                value=json.loads(self.rfile.read(size))
                if self.path=='/shutdown':
                    if value!={}: raise ValueError('LAYA_INPUT_INVALID')
                    self.reply(200,{'stopping':True})
                    threading.Thread(target=server.shutdown,daemon=True).start()
                    return
                if self.path=='/v1/judge/cancel':
                    if not isinstance(value,dict) or set(value)!={'requestId'} or not isinstance(value['requestId'],str) or not 1<=len(value['requestId'])<=128:
                        raise ValueError('LAYA_INPUT_INVALID')
                    jobs=engine.cancel(value['requestId'])
                    for job in jobs:
                        if not job.done.wait(config['stopTimeoutSeconds']*2+2):
                            raise LayaError('LAYA_CANCEL_UNKNOWN')
                    return self.reply(200,{'settled':True,'cancelled':bool(jobs)})
                if self.path!='/v1/judge':
                    return self.reply(404,{'error':'NOT_FOUND'})
                identity,input=validate_request(value)
                job=engine.reserve(identity,input)
                job.done.wait()
                if job.error: raise job.error
                self.reply(200,job.result)
            except ValueError as error:
                self.reply(422,{'error':str(error)[:80]})
            except Exception as error:
                self.reply(getattr(error,'status',503),{'error':getattr(error,'code','LAYA_FAILED')})
    server=ThreadingHTTPServer(('127.0.0.1',config['port']),Handler)
    if config.get('readyFile'):
        Path(config['readyFile']).write_text(str(server.server_address[1]),encoding='utf-8')
    try:
        server.serve_forever()
    finally:
        engine.close()
        server.server_close()


def read_config(path):
    value=json.loads(Path(path).read_text(encoding='utf-8-sig'))
    defaults={'gpu':0,'port':31884,'idleSeconds':300,'cacheBudgetGiB':3,'ramPressureRatio':.9,
        'minimumAvailableGiB':4,'pressureWaitSeconds':20,'queueLimit':32,'requestTimeoutSeconds':120,
        'stopTimeoutSeconds':10,'monitorSeconds':1,'pressureGrowthMiB':512,'pressureGrowthSeconds':3,
        'pressureMemoryRatio':.9,'pressureUtilization':90,'pressureUtilizationSeconds':5,'maximumRequestBytes':1048576}
    config={**defaults,**value}
    for key in defaults:
        if type(config[key]) not in (int,float) or not math.isfinite(config[key]) or config[key]<0:
            raise ValueError('Invalid Laya setting: '+key)
    for key in ('idleSeconds','pressureWaitSeconds','queueLimit','requestTimeoutSeconds','stopTimeoutSeconds','monitorSeconds','maximumRequestBytes'):
        if config[key]<=0: raise ValueError('Laya setting must be positive: '+key)
    if not 0<config['ramPressureRatio']<=1 or not 0<config['pressureMemoryRatio']<=1 or not 0<=config['pressureUtilization']<=100 or type(config['port']) is not int or not 0<=config['port']<=65535 or type(config['gpu']) is not int or config['gpu']<0:
        raise ValueError('Invalid Laya resource configuration')
    for key in ('queueLimit','maximumRequestBytes'):
        if type(config[key]) is not int: raise ValueError('Laya integer setting required: '+key)
    for key in ('model','tokenFile','workerScript'):
        if key in config and not Path(config[key]).is_absolute(): raise ValueError('Laya paths must be absolute: '+key)
    return config


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--config',required=True)
    run(read_config(parser.parse_args().config))
