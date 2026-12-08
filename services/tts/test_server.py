"""Admission and eviction acceptance uses barriers rather than GPU load or timing races."""
import importlib.util
import io
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace
import wave

import pytest

spec = importlib.util.spec_from_file_location('tts_server_test',Path(__file__).with_name('server.py'))
server = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = server
spec.loader.exec_module(server)


def wait(predicate, timeout=3):
    deadline = time.monotonic()+timeout
    while time.monotonic()<deadline:
        if predicate():
            return
        time.sleep(.005)
    raise AssertionError('Condition did not settle')


class Telemetry:
    used = 1 << 30
    percent = 40
    available = 24 << 30
    failed = False

    def __call__(self):
        if self.failed:
            raise RuntimeError('NVML unavailable')
        return self.used,8 << 30,0,SimpleNamespace(percent=self.percent,available=self.available,total=40 << 30)


class Worker:
    def __init__(self):
        self.calls = []
        self.entered = threading.Event()
        self.release = threading.Event()
        self.block = False
        self.stops = 0
        self.failure = None

    def command(self, request, job):
        self.calls.append((request['command'],request.get('text')))
        if request['command']=='synthesize':
            self.entered.set()
            if self.block:
                while not self.release.wait(.005):
                    if job.cancelled.is_set():
                        raise server.TtsError('TTS_CANCELLED',409)
        if self.failure and request['command']==self.failure[0]:
            raise server.TtsError(self.failure[1])
        if request['command']=='synthesize':
            with wave.open(request['path'],'wb') as audio:
                audio.setparams((1,2,24000,0,'NONE','not compressed'))
                audio.writeframes(b'\x00\x00'*240)
        return {'weight_cache_bytes':3 << 30} if request['command']=='suspend' else {}

    def stop(self):
        self.stops += 1


@pytest.fixture
def fixture(tmp_path):
    path = tmp_path/'config.json'
    paths = {key:str(tmp_path/key) for key in ('library','model','referenceAudio','referenceCache','tokenFile','temporaryDirectory','cudaDirectory','tokenCacheDirectory')}
    path.write_text(json.dumps({**paths,'idleSeconds':.1,'monitorSeconds':.01,'pressureWaitSeconds':.08,'modelSha256':'fixture'}))
    telemetry, worker = Telemetry(), Worker()
    engine = server.Engine(server.read_config(path),telemetry,worker)
    yield engine,telemetry,worker
    worker.release.set()
    engine.close()


def submit(engine,identity='one',text='こんにちは'):
    return engine.reserve(identity,text,{'seed':1234})


def test_idle_suspends_to_ram_then_restores_without_eager_loading(fixture):
    engine,_,worker = fixture
    job=submit(engine)
    assert job.done.wait(2) and job.result.startswith(b'RIFF')
    wait(lambda:engine.residency=='ram')
    assert engine.status()['cache']['weight_cache_bytes']==3 << 30
    calls=len(worker.calls)
    time.sleep(.12)
    assert len(worker.calls)==calls
    next_job=submit(engine,'two')
    assert next_job.done.wait(2) and next_job.result==job.result
    assert [command for command,_ in worker.calls].count('load')==2


def test_pressure_wait_expires_once_without_loading(fixture):
    engine,telemetry,worker=fixture
    telemetry.used=8 << 30
    engine.sample()
    started=time.monotonic()
    job=submit(engine)
    assert job.done.wait(2)
    assert time.monotonic()-started>=engine.config['pressureWaitSeconds']
    assert job.error.code=='TTS_GPU_PRESSURE'
    assert worker.calls==[]


def test_pressure_recovery_before_deadline_runs_the_waiting_job(fixture):
    engine,telemetry,worker=fixture
    engine.config['pressureWaitSeconds']=2
    with engine.condition:
        telemetry.used=8 << 30
        engine.sample()
        job=submit(engine)
        assert not job.done.is_set()
        telemetry.used=1 << 30
        engine.detector.reset()
        engine.sample()
    assert job.done.wait(2) and job.error is None
    assert worker.calls[0][0]=='load'


def test_pressure_drains_only_the_preexisting_queue(fixture):
    engine,telemetry,worker=fixture
    worker.block=True
    first=submit(engine,'first')
    assert worker.entered.wait(2)
    second=submit(engine,'second')
    telemetry.used=8 << 30
    engine.sample()
    last=submit(engine,'last')
    worker.release.set()
    assert first.done.wait(2) and first.error is None
    assert second.done.wait(2) and second.error is None
    wait(lambda:engine.residency=='ram')
    assert last.done.wait(2) and last.error.code=='TTS_GPU_PRESSURE'
    assert [text for command,text in worker.calls if command=='synthesize']==['こんにちは','こんにちは']


def test_ram_pressure_fully_unloads_without_requesting_gpu(fixture):
    engine,telemetry,worker=fixture
    assert submit(engine).done.wait(2)
    wait(lambda:engine.residency=='ram')
    telemetry.available=1 << 30
    telemetry.percent=98
    engine.sample()
    wait(lambda:engine.residency=='unloaded')
    assert worker.stops and engine.native=={}
    calls=len(worker.calls)
    telemetry.available=24 << 30
    telemetry.percent=40
    engine.sample()
    time.sleep(.05)
    assert len(worker.calls)==calls


def test_ram_preflight_does_not_allocate_cache_below_headroom(fixture):
    engine,telemetry,worker=fixture
    telemetry.available=6 << 30
    assert submit(engine).done.wait(2)
    wait(lambda:engine.residency=='unloaded')
    assert ('suspend',None) not in worker.calls


def test_cancellation_settles_active_worker_and_never_publishes_audio(fixture):
    engine,_,worker=fixture
    worker.block=True
    job=submit(engine)
    assert worker.entered.wait(2)
    engine.cancel('one')
    assert job.done.wait(2)
    assert job.error.code=='TTS_CANCELLED' and job.result is None
    assert engine.residency=='unloaded'


def test_queued_cancellation_settles_without_loading(fixture):
    engine,telemetry,worker=fixture
    with engine.condition:
        telemetry.used=8 << 30
        engine.sample()
        job=submit(engine)
        engine.cancel('one')
        assert job.done.is_set()
    assert job.error.code=='TTS_CANCELLED'
    assert not worker.calls


@pytest.mark.parametrize('command,code',[('load','TTS_LOAD_FAILED'),('synthesize','TTS_INFERENCE_FAILED')])
def test_native_failure_returns_its_stage_and_releases_the_instance(fixture,command,code):
    engine,_,worker=fixture
    worker.failure=(command,code)
    job=submit(engine)
    assert job.done.wait(2)
    assert job.error.code==code and job.result is None
    assert engine.residency=='unloaded' and worker.stops
    assert engine.status()['error']==code


def test_failed_instance_cannot_reload_the_frozen_queue_under_pressure(fixture):
    engine,telemetry,worker=fixture
    worker.block=True
    first=submit(engine,'first')
    assert worker.entered.wait(2)
    second=submit(engine,'second')
    telemetry.used=8 << 30
    engine.sample()
    worker.failure=('synthesize','TTS_INFERENCE_FAILED')
    worker.release.set()
    assert first.done.wait(2) and first.error.code=='TTS_INFERENCE_FAILED'
    assert second.done.wait(2) and second.error.code=='TTS_GPU_PRESSURE'
    assert [command for command,_ in worker.calls].count('load')==1


def test_unavailable_monitor_refuses_admission(fixture):
    engine,telemetry,worker=fixture
    telemetry.failed=True
    engine.sample()
    with pytest.raises(server.TtsError,match='TTS_GPU_MONITOR_UNAVAILABLE'):
        submit(engine)
    assert not worker.calls


def test_monitor_failure_rejects_already_waiting_job_with_monitor_error(fixture):
    engine,telemetry,worker=fixture
    with engine.condition:
        telemetry.used=8 << 30
        engine.sample()
        job=submit(engine)
        telemetry.failed=True
        engine.sample()
        assert job.done.is_set()
    assert job.error.code=='TTS_GPU_MONITOR_UNAVAILABLE'
    assert not worker.calls


def test_used_percentage_alone_unloads_ram_cache(fixture):
    engine,telemetry,_=fixture
    assert submit(engine).done.wait(2)
    wait(lambda:engine.residency=='ram')
    telemetry.percent=90
    assert telemetry.available>4 << 30
    engine.sample()
    wait(lambda:engine.residency=='unloaded')


def test_wire_validation_rejects_expression_and_seed_outside_native_range():
    value={'requestId':'fixture','text':'こんにちは','inference':{'temperature':.8,'top_k':30,'top_p':.8,'max_tokens':1024,'do_sample':True,'seed':-1}}
    assert server.validate_request(value)==value
    with pytest.raises(server.TtsError):
        server.validate_request({**value,'expression':'happy'})
    with pytest.raises(server.TtsError):
        server.validate_request({**value,'inference':{**value['inference'],'seed':-2}})
