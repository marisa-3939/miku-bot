"""Evaluate the real local HTTP worker and fit global alpha levels without sending chat."""
import json, sqlite3, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path
root=Path(__file__).resolve().parents[2]
config=json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
source=(root/'src/functional-prompts.ts').read_text(encoding='utf-8')
def prompt(key):
    line=next(l.strip().rstrip(',') for l in source.splitlines() if l.strip().startswith('"'+key+'":'))
    return json.loads('{'+line+'}')[key]['template']
options=json.dumps({**json.loads(prompt('behavior-options')), 'quiet':json.loads(prompt('behavior-quiet'))},ensure_ascii=False)
connection=sqlite3.connect('file:'+str(Path(sys.argv[2]).resolve()).replace('\\','/')+'?mode=ro',uri=True)
samples=[]; seen=set()
for (body,) in connection.execute('SELECT body FROM behavior_decisions ORDER BY created_at DESC LIMIT 500'):
    d=json.loads(body); inp=d.get('input',{})
    if d.get('scene')!='owner_private' or d.get('trigger')!='incoming':continue
    text=inp.get('current','')
    if not text or text in seen:continue
    seen.add(text); samples.append(('calibration',inp))
    if len(samples)>=40:break
for text in ['早上好呀','今天过得怎么样？','可以陪我聊聊吗？','晚饭吃什么好呢？','我今天有点累','这个报错你能解释一下吗？','帮我想一个名字吧','明天可能要下雨了','你喜欢这首歌吗？','我刚刚到家','这张图片真好看[图片]','[语音转写]今天真开心','哈哈我也这么觉得','睡醒了记得喝水','刚才那个话题接着说吧','谢谢你帮我','你在做什么呢？','早安，昨晚睡得好吗？','我准备去散步了','有人发广告说稳赚十倍，是不是骗人的？']:
    samples.append(('calibration',{'current':text,'history':[],'summary':''}))
for text in ['刚刚下班，终于可以休息了','午后阳光照进屋里，挺舒服的','这周工作好多，有点烦','我买了一本新书，准备晚上看','你觉得养猫需要准备哪些东西？','帮我看看这句话有没有语病','附近新开了一家面馆，改天去尝尝','晚安，我先去休息了','今天跑了三公里，腿好酸','刚看完一部电影，结尾很感人','电脑又卡住了，该怎么排查？','终于把房间收拾干净了','今天忘带伞，被雨淋了一路','推荐几个适合周末做的事情吧','朋友送了我一盆植物，不知道怎么养','我想学做饭，从哪道菜开始好？','今天遇见老同学，聊了很久','刚泡了一杯热茶','下午有个重要会议，有点紧张','你能给我讲个小故事吗？']:
    samples.append(('acceptance',{'current':text,'history':[],'summary':''}))
def request(path,body=None):
    data=None if body is None else json.dumps(body,ensure_ascii=False).encode()
    req=urllib.request.Request('http://127.0.0.1:'+ready.read_text()+path,data=data,headers={'Authorization':'Bearer '+Path(config['tokenFile']).read_text().strip(),'Content-Type':'application/json'})
    with urllib.request.urlopen(req,timeout=180) as response:return json.load(response)
with tempfile.TemporaryDirectory() as folder:
    ready=Path(folder)/'ready';cfg=Path(folder)/'config.json'
    config.update(port=0,readyFile=str(ready),workerScript=str(root/'services/laya/worker.py'))
    cfg.write_text(json.dumps(config),encoding='utf-8')
    process=subprocess.Popen([sys.executable,str(root/'services/laya/server.py'),'--config',str(cfg)],stdout=subprocess.DEVNULL)
    results=[]
    try:
        for _ in range(300):
            if ready.exists():break
            if process.poll() is not None:raise RuntimeError('Service exited')
            time.sleep(.1)
        for split,inp in samples:
            x={'current':inp['current'],'history':inp.get('history',[]),'summary':inp.get('summary',''),'instruction':'主人私聊；机器人当前清醒；当前为白天；incoming 新来讯。','options':options,'maxTokens':4096}
            out=request('/v1/judge',x)
            q=sum(out['quality'][k]*v for k,v in {'meaningless':-.5,'junk':-.4,'advertisement':-1,'chat':.5,'important':.8}.items())
            r=max(0,sum(out['intent'][k]*v for k,v in {'no':-.25,'maybe':.2,'yes':.5,'important':1}.items()))
            results.append({'split':split,'input':x,'Q':q,'R':r,'output':out})
        def rate(alpha,split):
            rows=[r for r in results if r['split']==split]
            return sum(max(0,min(1,(r['Q']+alpha*r['R']-.1+.02)/.04)) for r in rows)/len(rows)
        levels=[]
        for target in [.1,.4,.6,.8,.97]:
            lo=0;hi=1
            while rate(hi,'calibration')<target and hi<1024:hi*=2
            for _ in range(60):
                mid=(lo+hi)/2
                if rate(mid,'calibration')<target:lo=mid
                else:hi=mid
            levels.append(round((lo+hi)/2,3))
        report={'alphaLevels':levels,'calibrationCount':sum(r['split']=='calibration' for r in results),'acceptanceCount':20,'calibrationRates':[rate(a,'calibration') for a in levels],'acceptanceRates':[rate(a,'acceptance') for a in levels],'results':results}
        (root/'.generated/laya/choice-calibration.json').write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding='utf-8')
        print(json.dumps({k:v for k,v in report.items() if k!='results'}),flush=True)
    finally:
        try:request('/shutdown',{})
        finally:process.wait(timeout=30)
