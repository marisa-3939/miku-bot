"""Real CUDA cloning, RAM restoration, full eviction and twenty-second pressure rejection."""
import argparse
import hashlib
import json
from pathlib import Path
import time

from server import Engine, read_config


def wait(predicate, timeout=30):
    deadline=time.monotonic()+timeout
    while time.monotonic()<deadline:
        if predicate():
            return
        time.sleep(.1)
    raise AssertionError('Lifecycle did not settle')


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--config',required=True)
    parser.add_argument('--report-directory',required=True)
    args=parser.parse_args()
    folder=Path(args.report_directory).resolve()
    folder.mkdir(parents=True,exist_ok=True)
    config=read_config(args.config)
    config['idleSeconds']=1
    engine=Engine(config)
    report={'reference':'station_sounds_miku.mp3','backend':'native CUDA Q4_K_M','stages':[]}
    options={'temperature':.8,'top_k':30,'top_p':.8,'max_tokens':1024,'do_sample':True,'seed':1234}
    try:
        for identity in ('cold','restored'):
            started=time.monotonic()
            job=engine.reserve(identity,'こんにちは、今日も会えてうれしいです。',options)
            assert job.done.wait(125),'Synthesis did not settle'
            if job.error:
                raise job.error
            assert job.result and job.result[:4]==b'RIFF'
            (folder/(identity+'.wav')).write_bytes(job.result)
            report['stages'].append({'stage':identity,'seconds':time.monotonic()-started,
                'wavSha256':hashlib.sha256(job.result).hexdigest(),'status':engine.status()})
            wait(lambda:engine.residency=='ram',120)
            engine.sample()
            state=engine.status()
            assert 0<state['cache']['weight_cache_bytes']<=3*2**30
            report['stages'].append({'stage':identity+'-ram','status':state})
            print(json.dumps({'stage':identity,'status':'passed','cachedBytes':state['cache']['weight_cache_bytes']}),flush=True)
        assert (folder/'cold.wav').read_bytes()==(folder/'restored.wav').read_bytes(),'RAM restoration changed fixed-seed audio'
        config['minimumAvailableGiB']=1000000
        engine.sample()
        wait(lambda:engine.residency=='unloaded')
        assert engine.worker.process is None
        report['stages'].append({'stage':'full-unload','injectedRamThreshold':True,'status':engine.status()})
        config['minimumAvailableGiB']=4
        config['pressureMemoryRatio']=.000001
        engine.sample()
        started=time.monotonic()
        job=engine.reserve('pressure','こんにちは',options)
        assert job.done.wait(25)
        elapsed=time.monotonic()-started
        assert job.error and job.error.code=='TTS_GPU_PRESSURE'
        assert elapsed>=20 and engine.worker.process is None
        report['stages'].append({'stage':'pressure-rejection','seconds':elapsed,'injectedGpuThreshold':True,'status':engine.status()})
        report['passed']=True
        print(json.dumps({'pressureWaitSeconds':elapsed,'audioEquivalent':True,'passed':True}),flush=True)
    finally:
        engine.close()
        (folder/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')


if __name__=='__main__':
    main()
