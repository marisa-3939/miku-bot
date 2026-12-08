"""Fit shared timer offsets from disjoint historical reply windows using the CUDA API."""
import argparse
import datetime as dt
import json
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    parser.add_argument('--database', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--extend', action='store_true', help='Evaluate every remaining disjoint historical fragment without refitting offsets')
    parser.add_argument('--constructed', action='store_true', help='Add independent topic-complete cases, refit on training only, then evaluate a fresh holdout')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[2]
    source = (root/'src/functional-prompts.ts').read_text(encoding='utf-8')

    def prompt(key):
        line = next(line.strip().rstrip(',') for line in source.splitlines() if line.strip().startswith('"'+key+'":'))
        return json.loads('{'+line+'}')[key]['template']

    db = sqlite3.connect('file:'+str(Path(args.database).resolve()).replace('\\', '/')+'?mode=ro', uri=True)
    settings = json.loads(db.execute("SELECT value FROM meta WHERE key='settings'").fetchone()[0])['behavior']
    conversations = [r[0] for r in db.execute("SELECT DISTINCT conversation FROM behavior_decisions WHERE json_extract(body,'$.scene')='owner_private' AND conversation NOT LIKE '%debug%'")]
    windows = []
    seen = set()
    for conversation in conversations:
        rows = [(seq, json.loads(body)) for seq, body in db.execute('SELECT seq,body FROM messages WHERE conversation=? ORDER BY seq', (conversation,))]
        start = 0
        for index, (seq, row) in enumerate(rows):
            if row['direction'] != 'out' or index-start < 3:
                continue
            # Keep a complete outgoing batch; following segments belong to the same fragment.
            if index+1 < len(rows) and rows[index+1][1]['direction'] == 'out':
                continue
            batch = rows[start:index+1]
            start = index+1
            history = []
            signature = []
            for _, message in batch:
                if any(s['type'] == 'system' for s in message['segments']):
                    continue
                content = ''.join(str(s['data'].get('text', s['data'].get('summary', '[图片]' if s['type']=='image' else '['+s['type']+']'))) for s in message['segments'])
                signature.append(content)
                history.append(json.dumps({'speaker':message['name'], 'time':dt.datetime.fromtimestamp(message['time']/1000).astimezone().isoformat(), 'direction':message['direction'], 'content':content}, ensure_ascii=False))
            key = '\n'.join(signature)
            if len(history) < 3 or key in seen:
                continue
            seen.add(key)
            windows.append({'conversation':conversation, 'through':seq, 'history':history[-24:], 'lastAt':row['time'], 'origin':'history'})
    db.close()
    # Non-overlapping chronological fragments stay together; acceptance never feeds the fit.
    windows.sort(key=lambda w: w['lastAt'])
    previous = json.loads(Path(args.output).read_text(encoding='utf-8')) if args.extend or args.constructed else None
    used = {(r['conversation'],r['through']) for r in previous['results']} if previous else set()
    selected = [w for w in windows if (w['conversation'],w['through']) not in used] if previous else windows[-60:]
    if args.constructed:
        from timer_cases import samples
        selected = samples()
        for sample in selected:
            sample['lastAt'] = 1793498400000
            sample['history'] = [json.dumps({'speaker':'主人' if i%2==0 else 'Miku', 'time':'2026-11-01 13:'+str(40+i).zfill(2), 'direction':'in' if i%2==0 else 'out', 'content':text},ensure_ascii=False) for i,text in enumerate(sample.pop('texts'))]
    if not previous and len(selected) < 60:
        raise RuntimeError('Need 60 disjoint historical fragments; available='+str(len(selected)))
    for index, sample in enumerate(selected):
        if not args.constructed:
            sample['split'] = 'calibration' if not previous and index < 40 else 'acceptance'
        sample['delayMs'] = [1200000, 2400000, 7200000, 21600000][index % 4]
    config = json.loads(Path(args.config).read_text(encoding='utf-8-sig'))
    with tempfile.TemporaryDirectory() as folder:
        ready = Path(folder)/'ready'
        cfg = Path(folder)/'config.json'
        config.update(port=0, readyFile=str(ready), workerScript=str(root/'services/laya/worker.py'))
        cfg.write_text(json.dumps(config), encoding='utf-8')
        process = subprocess.Popen([sys.executable, str(root/'services/laya/server.py'), '--config', str(cfg)], stdout=subprocess.DEVNULL)

        def request(path, body=None):
            data = None if body is None else json.dumps(body, ensure_ascii=False).encode()
            req = urllib.request.Request('http://127.0.0.1:'+ready.read_text()+path, data=data,
                headers={'Authorization':'Bearer '+Path(config['tokenFile']).read_text().strip(), 'Content-Type':'application/json'})
            with urllib.request.urlopen(req, timeout=180) as response:
                return json.load(response)

        results = [r for r in previous['results'] if not args.constructed or r['origin']=='history'] if previous else []
        try:
            for _ in range(300):
                if ready.exists():
                    break
                if process.poll() is not None:
                    raise RuntimeError('Service exited')
                time.sleep(.1)
            for index, sample in enumerate(selected):
                clock = dt.datetime.fromtimestamp((sample['lastAt']+sample['delayMs'])/1000).astimezone().replace(hour=14, minute=index % 60)
                instruction = prompt('behavior-judge')
                for key, value in {'scene':'owner_private', 'trigger':'timer', 'time':clock.isoformat(), 'timeHint':json.loads(prompt('behavior-time-hints'))['day'], 'sleep':'当前清醒。'}.items():
                    instruction = instruction.replace('{{'+key+'}}', value)
                inp = {'current':'没有新来讯；根据近期交流材料判断这次主动机会。', 'history':sample['history'], 'summary':'', 'instruction':instruction, 'options':json.dumps({**json.loads(prompt('behavior-options')), 'quiet':json.loads(prompt('behavior-quiet'))},ensure_ascii=False), 'maxTokens':settings['contextTokens']}
                output = request('/v1/judge', inp)
                q = sum(output['quality'][key]*value for key, value in settings['qualityWeights'].items())
                r = max(0, sum(output['intent'][key]*value for key, value in settings['intentWeights'].items()))
                results.append({**sample, 'input':inp, 'output':output, 'Q':q, 'R':r, 'score':q+settings['alphaLevels'][2]*r})
                if (index+1) % 10 == 0:
                    print(json.dumps({'completed':index+1, 'total':len(selected)}), flush=True)
            jitter = settings['jitter']
            threshold = settings['scenes']['owner_private']['threshold']

            def rate(offset, split, historical=False):
                rows = [row for row in results if row['split'] == split and (split!='acceptance' or not args.constructed or (row['origin']=='history' if historical else row['origin']=='constructed'))]
                return sum(max(0, min(1, (row['score']-threshold-offset+jitter)/(2*jitter))) if jitter else float(row['score'] >= threshold+offset) for row in rows)/len(rows)

            offsets = previous['timerOffsets'] if previous and not args.constructed else {}
            for label, target in ([] if previous and not args.constructed else zip(['certain', 'likely', 'possible', 'unlikely', 'rare'], [.95, .7, .5, .3, .1])):
                lo, hi = -8, 8
                for _ in range(70):
                    mid = (lo+hi)/2
                    if rate(mid, 'calibration') > target:
                        lo = mid
                    else:
                        hi = mid
                offsets[label] = round((lo+hi)/2, 3)
            report = {'timerOffsets':offsets, 'availableHistoryFragments':len(windows), 'calibrationCount':sum(r['split']=='calibration' for r in results), 'acceptanceCount':sum(r['split']=='acceptance' and (not args.constructed or r['origin']=='constructed') for r in results),
                'alpha':settings['alphaLevels'][2], 'threshold':threshold, 'jitter':jitter,
                'calibrationRates':{k:rate(v, 'calibration') for k,v in offsets.items()}, 'acceptanceRates':{k:rate(v, 'acceptance') for k,v in offsets.items()},
                'limitations':['Owner-only historical fragments; replay clock normalized to awake daytime.', 'Group/sleep and constructed material require separate scenario checks; these rates are not per-message probabilities.'], 'results':results}
            if previous:
                report['initialAcceptanceRates'] = previous['acceptanceRates']
                report['extendedWithoutRefitting'] = not args.constructed
            if args.constructed:
                report['historicalAcceptanceRates'] = {k:rate(v,'acceptance',True) for k,v in offsets.items()}
                report['limitations'] = ['Mixed historical/constructed training with a fresh, topic-disjoint constructed holdout; historical distribution shift is reported separately.', 'Replay clock is normalized to awake daytime; no per-message probability guarantee.']
            Path(args.output).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
            print(json.dumps({k:v for k,v in report.items() if k != 'results'}), flush=True)
        finally:
            try:
                request('/shutdown', {})
            finally:
                process.wait(timeout=30)


if __name__ == '__main__':
    main()
