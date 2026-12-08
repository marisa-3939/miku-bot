"""Isolated CUDA acceptance: cold load, hot judgment, RAM suspension and restoration."""
import argparse
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--config',required=True)
    parser.add_argument('--inputs',required=True)
    parser.add_argument('--report',required=True)
    parser.add_argument('--runs',type=int,default=3)
    parser.add_argument('--pressure-only',action='store_true')
    args=parser.parse_args()
    config=json.loads(Path(args.config).read_text(encoding='utf-8-sig'))
    token=Path(config['tokenFile']).read_text(encoding='utf-8').strip()
    input=json.loads(Path(args.inputs).read_text(encoding='utf-8'))[0]
    report_path=Path(args.report).resolve()
    report_path.parent.mkdir(parents=True,exist_ok=True)
    report={'cuda':True,'systemDiskCacheCleared':False,'thresholdInjection':True,
            'injected':{'idleSeconds':.6,'pressureMemoryRatio':.000001 if args.pressure_only else 1,
                        'pressureGrowthMiB':100000,'pressureUtilization':100},'runs':[]}
    def save():
        report_path.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    for index in range(args.runs if not args.pressure_only else 1):
        directory=report_path.parent/f'run-{index+1}'
        directory.mkdir(exist_ok=False)
        ready=directory/'ready'
        cfg=directory/'config.json'
        settings={**config,**report['injected'],'port':0,'readyFile':str(ready),
                  'workerScript':str(Path(__file__).with_name('worker.py').resolve())}
        cfg.write_text(json.dumps(settings),encoding='utf-8')
        env={**os.environ,'PYTHONDONTWRITEBYTECODE':'1','HF_HUB_OFFLINE':'1','TRANSFORMERS_OFFLINE':'1'}
        with (directory/'stdout.log').open('w',encoding='utf-8') as stdout, (directory/'stderr.log').open('w',encoding='utf-8') as stderr:
            process=subprocess.Popen([sys.executable,str(Path(__file__).with_name('server.py')),'--config',str(cfg)],
                stdout=stdout,stderr=stderr,env=env,creationflags=subprocess.CREATE_NO_WINDOW if sys.platform=='win32' else 0)
            sample={'requests':[]}
            report['runs'].append(sample)
            def request(path,body=None,authorized=True):
                data=None if body is None else json.dumps(body,ensure_ascii=False).encode('utf-8')
                req=urllib.request.Request(f'http://127.0.0.1:{ready.read_text()}{path}',data=data,
                    headers={'Authorization':'Bearer '+token if authorized else '', 'Content-Type':'application/json'})
                with urllib.request.urlopen(req,timeout=150) as response:
                    return json.load(response)
            try:
                deadline=time.monotonic()+30
                while not ready.exists():
                    if process.poll() is not None or time.monotonic()>deadline:
                        raise RuntimeError('LAYA_SERVICE_START_FAILED')
                    time.sleep(.02)
                sample['before']=request('/status')
                assert sample['before']['residency']=='unloaded'
                try:
                    request('/status',authorized=False)
                    raise AssertionError('Unauthenticated request accepted')
                except urllib.error.HTTPError as error:
                    assert error.code==401
                if args.pressure_only:
                    started=time.monotonic()
                    try:
                        request('/v1/judge',input)
                        raise AssertionError('Pressure request accepted')
                    except urllib.error.HTTPError as error:
                        assert error.code==503 and json.load(error)['error']=='LAYA_GPU_PRESSURE'
                    sample['pressureWaitSeconds']=time.monotonic()-started
                    assert 19<=sample['pressureWaitSeconds']<=25
                    assert request('/status')['residency']=='unloaded'
                else:
                    outputs=[]
                    for kind in ['cold','warm','ramRestore','warmRestored']:
                        if kind=='ramRestore':
                            deadline=time.monotonic()+15
                            while (status:=request('/status'))['residency']!='ram':
                                if time.monotonic()>deadline:
                                    sample['suspensionFailure']=status;save()
                                    raise RuntimeError('LAYA_RAM_SUSPENSION_FAILED')
                                time.sleep(.03)
                            sample['ram']=status
                            assert status['cache']['weight_cache_bytes']>0 and status['cache']['cudaAllocatedBytes']==0
                        started=time.perf_counter()
                        result=request('/v1/judge',input)
                        elapsed=(time.perf_counter()-started)*1000
                        assert result['evidence']['device'].startswith('cuda:')
                        outputs.append(result)
                        sample['requests'].append({'kind':kind,'httpMs':elapsed,'timings':result['evidence']['timings'],
                            'predictMs':result['evidence']['milliseconds'],'stateTokens':result['evidence']['stateTokens']})
                        save()
                        print(json.dumps({'run':index+1,**sample['requests'][-1]}),flush=True)
                    assert outputs[0]['quietMs']==outputs[2]['quietMs']
                    assert all(abs(outputs[0][key][option]-outputs[2][key][option])<=.0001
                               for key in ['quality','intent'] for option in outputs[0][key])
                    sample['restoredEquivalent']=True
                request('/shutdown',{})
                process.wait(timeout=30)
                assert process.returncode==0
            finally:
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=30)
                sample['exitCode']=process.returncode
                save()
    if not args.pressure_only:
        cold=[r['httpMs'] for run in report['runs'] for r in run['requests'] if r['kind']=='cold']
        restore=[r['httpMs'] for run in report['runs'] for r in run['requests'] if r['kind']=='ramRestore']
        report['coldMedianMs']=statistics.median(cold)
        report['restoreMedianMs']=statistics.median(restore)
        report['restoreTargetPassed']=report['restoreMedianMs']<5000 and report['coldMedianMs']/report['restoreMedianMs']>=3
        save()
        if not report['restoreTargetPassed']:
            raise RuntimeError('LAYA_RESTORE_LATENCY_TARGET_MISSED')
    print(json.dumps({'report':str(report_path),'passed':True}),flush=True)


if __name__=='__main__':
    main()
