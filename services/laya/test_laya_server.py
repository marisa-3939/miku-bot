"""Pressure and residency tests use owned fixtures, never the user's GPU workload."""
import importlib.util
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace

import pytest

spec = importlib.util.spec_from_file_location('laya_server_test', Path(__file__).with_name('server.py'))
server = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = server
spec.loader.exec_module(server)


def wait(predicate, timeout=3):
    deadline = time.monotonic()+timeout
    while time.monotonic()<deadline:
        if predicate():
            return
        time.sleep(.005)
    raise AssertionError('Laya state did not settle')


class Telemetry:
    used = 1 << 30
    available = 24 << 30
    percent = 40
    failed = False

    def __call__(self):
        if self.failed:
            raise RuntimeError('Fixture telemetry unavailable')
        return self.used, 8 << 30, 0, SimpleNamespace(percent=self.percent, available=self.available, total=40 << 30)


class Worker:
    def __init__(self):
        self.calls = []
        self.entered = threading.Event()
        self.release = threading.Event()
        self.block = False
        self.stops = 0
        self.failure = None

    def command(self, request, job):
        command = request['command']
        self.calls.append(command)
        if self.failure == command:
            raise server.LayaError('LAYA_FIXTURE_FAILURE')
        if command == 'judge':
            self.entered.set()
            while self.block and not self.release.wait(.005):
                if job.cancelled.is_set():
                    raise server.LayaError('LAYA_CANCELLED', 409)
            return {'quality':dict(meaningless=0, junk=0, advertisement=0, chat=1, important=0),
                    'intent':dict(no=0, maybe=0, yes=1, important=0), 'quietMs':1000,
                    'evidence':{'milliseconds':1, 'timings':{'preprocessMs':.1, 'predictMs':1}}}
        return {'model_bytes':128 << 20, 'weight_cache_bytes':128 << 20 if command == 'suspend' else 0,
                'cudaAllocatedBytes':0}

    def stop(self):
        self.stops += 1


@pytest.fixture
def fixture(tmp_path):
    token = tmp_path/'token.txt'
    token.write_text('fixture-only-not-a-real-credential-'+'x'*32)
    path = tmp_path/'config.json'
    path.write_text(json.dumps({'tokenFile':str(token), 'modelSha256':'fixture', 'idleSeconds':.15,
                                'monitorSeconds':.01, 'pressureWaitSeconds':.08, 'pressureGrowthMiB':100000}))
    worker, telemetry = Worker(), Telemetry()
    engine = server.Engine(server.read_config(path), telemetry, worker)
    yield engine, telemetry, worker
    worker.release.set()
    engine.close()


def submit(engine, identity='one'):
    return engine.reserve(identity, {})


def test_idle_retains_ram_and_restores_without_restarting_worker(fixture):
    engine, _, worker = fixture
    first = submit(engine)
    assert first.done.wait(2) and first.result['quietMs'] == 1000
    wait(lambda:engine.residency == 'ram')
    assert worker.calls == ['load','judge','suspend'] and worker.stops == 0
    before = list(worker.calls)
    time.sleep(.06)
    assert worker.calls == before
    second = submit(engine, 'two')
    assert second.done.wait(2) and second.result['evidence']['timings']['coldLoadMs'] == 0
    assert 'restoreMs' in second.result['evidence']['timings'] and worker.stops == 0


@pytest.mark.parametrize('kind', ['available','ratio'])
def test_ram_pressure_fully_evicts_without_reloading(fixture, kind):
    engine, telemetry, worker = fixture
    assert submit(engine).done.wait(2)
    wait(lambda:engine.residency == 'ram')
    if kind == 'available':
        telemetry.available = 3 << 30
    else:
        telemetry.percent = 90
    engine.sample()
    wait(lambda:engine.residency == 'unloaded')
    calls = len(worker.calls)
    time.sleep(.04)
    assert len(worker.calls) == calls and worker.stops >= 1


def test_preflight_includes_proposed_ram_copy(fixture):
    engine, telemetry, worker = fixture
    assert submit(engine).done.wait(2)
    telemetry.available = (4 << 30)+(127 << 20)
    engine.sample()
    wait(lambda:engine.residency == 'unloaded')
    assert 'suspend' not in worker.calls


def test_pressure_drains_only_previously_admitted_jobs(fixture):
    engine, telemetry, worker = fixture
    worker.block = True
    first = submit(engine)
    assert worker.entered.wait(2)
    second = submit(engine, 'two')
    telemetry.used = int(8*.95*2**30)
    engine.sample()
    assert engine.drain == {'one','two'}
    later = submit(engine, 'later')
    assert later.done.wait(1) and later.error.code == 'LAYA_GPU_PRESSURE'
    assert worker.calls.count('judge') == 1
    worker.release.set()
    assert first.done.wait(2) and second.done.wait(2)
    wait(lambda:engine.residency == 'ram')
    assert worker.calls.count('judge') == 2


def test_pressure_wait_recovers_without_eager_loading(fixture):
    engine, telemetry, worker = fixture
    telemetry.used = int(8*.95*2**30)
    engine.sample()
    job = submit(engine)
    assert worker.calls == []
    telemetry.used = 1 << 30
    engine.sample()
    assert job.done.wait(2) and job.result and worker.calls[:2] == ['load','judge']


def test_missing_telemetry_refuses_new_work(fixture):
    engine, telemetry, worker = fixture
    telemetry.failed = True
    engine.sample()
    with pytest.raises(server.LayaError, match='LAYA_GPU_MONITOR_UNAVAILABLE'):
        submit(engine)
    assert not worker.calls


def test_cancellation_settles_active_worker(fixture):
    engine, _, worker = fixture
    worker.block = True
    job = submit(engine)
    assert worker.entered.wait(2)
    assert engine.cancel('one') == [job]
    assert job.done.wait(2) and job.error.code == 'LAYA_CANCELLED'
    assert engine.residency == 'unloaded' and worker.stops >= 1


def test_restore_failure_is_visible_and_unloaded(fixture):
    engine, _, worker = fixture
    assert submit(engine).done.wait(2)
    wait(lambda:engine.residency == 'ram')
    worker.failure = 'load'
    job = submit(engine, 'two')
    assert job.done.wait(2) and job.error.code == 'LAYA_FIXTURE_FAILURE'
    assert engine.residency == 'unloaded' and engine.status()['error'] == 'LAYA_FIXTURE_FAILURE'


def test_wire_validation_and_optional_identity():
    value=dict(instruction='fixture', current='hello', history=[], summary='', maxTokens=4096, options='{}')
    identity, parsed = server.validate_request(value)
    assert identity and parsed == value
    assert server.validate_request({**value,'requestId':'fixture'})[0] == 'fixture'
    for invalid in [{**value,'model':'host-path'},{**value,'maxTokens':True},{**value,'requestId':''}]:
        with pytest.raises(ValueError):
            server.validate_request(invalid)


def test_config_rejects_nonfinite_limits(tmp_path):
    path = tmp_path/'config.json'
    for key,value in [('ramPressureRatio',2),('queueLimit',True),('cacheBudgetGiB',float('inf'))]:
        path.write_text(json.dumps({key:value}))
        with pytest.raises(ValueError):
            server.read_config(path)


def test_gpu_forward_guard_blocks_library_cpu_fallback():
    worker_spec = importlib.util.spec_from_file_location('laya_worker_guard', Path(__file__).with_name('worker.py'))
    worker = importlib.util.module_from_spec(worker_spec)
    worker_spec.loader.exec_module(worker)
    cuda = SimpleNamespace(device=SimpleNamespace(type='cuda'))
    cpu = SimpleNamespace(device=SimpleNamespace(type='cpu'))
    agent = SimpleNamespace(device=SimpleNamespace(type='cuda'))
    module = SimpleNamespace(parameters=lambda:[cuda], buffers=lambda:[])
    worker.require_gpu(agent, module)
    module.parameters = lambda:[cpu]
    with pytest.raises(worker.GpuOnlyError):
        worker.require_gpu(agent, module)
    assert not issubclass(worker.GpuOnlyError, RuntimeError)


def test_cancellation_can_overtake_http_admission(fixture):
    engine,_,worker=fixture
    assert engine.cancel('arrives-later')==[]
    with pytest.raises(server.LayaError,match='LAYA_CANCELLED'):
        submit(engine,'arrives-later')
    assert worker.calls==[]


def test_unconfirmed_eviction_is_not_reported_as_unloaded(fixture):
    engine,_,worker=fixture
    assert submit(engine).done.wait(2)
    original=worker.stop
    def failed_stop():
        raise server.LayaError('LAYA_WORKER_STOP_UNKNOWN')
    worker.stop=failed_stop
    try:
        worker.failure='suspend'
        wait(lambda:engine.status()['state']=='fault')
        status=engine.status()
        assert status['residency']=='unknown' and status['error']=='LAYA_WORKER_STOP_UNKNOWN'
        with pytest.raises(server.LayaError,match='LAYA_WORKER_STOP_UNKNOWN'):
            submit(engine,'two')
    finally:
        worker.stop=original
