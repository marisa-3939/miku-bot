"""Install the pinned decision service into the current stopped Windows runtime."""
import argparse
import hashlib
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

REVISION = '7b928d828b7b0e022f929d9bd2e44165aa270148'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', required=True)
    args = parser.parse_args()
    runtime = Path(args.runtime).resolve()
    target = runtime / 'tools' / 'laya'
    target.mkdir(parents=True, exist_ok=True)
    subprocess.check_call([sys.executable,'-m','pip','install','-r',str(Path(__file__).with_name('requirements.txt'))])
    from huggingface_hub import snapshot_download
    snapshot_download('convaiinnovations/laya', revision=REVISION, allow_patterns=['multilingual/*'], local_dir=str(target/'model'))
    for name in ('server.py','worker.py','requirements.txt'):
        shutil.copy2(Path(__file__).with_name(name), target/name)
    token = runtime/'credentials'/'laya-token.txt'
    if not token.exists():
        token.write_text(secrets.token_urlsafe(48), encoding='utf-8')
    shutil.copy2(Path(__file__).parent.parent/'gpu/gpu_pressure.py',target/'gpu_pressure.py')
    model = target/'model'/'multilingual'
    hashes = {str(path.relative_to(model)):hashlib.sha256(path.read_bytes()).hexdigest() for path in model.rglob('*') if path.is_file()}
    (target/'model-manifest.json').write_text(json.dumps({'revision':REVISION,'files':hashes},indent=2)+'\n',encoding='utf-8')
    config = {'model':str(model),'modelSha256':REVISION,'tokenFile':str(token),'gpu':0,'port':31884,
              'workerScript':str(target/'worker.py'),'idleSeconds':300,
              'cacheBudgetGiB':3,'ramPressureRatio':.9,'minimumAvailableGiB':4,'pressureWaitSeconds':20,
              'requestTimeoutSeconds':120,'stopTimeoutSeconds':10,'queueLimit':32}
    config_file = runtime/'config'/'laya.json'
    config_file.write_text(json.dumps(config,indent=2)+'\n',encoding='utf-8')
    controller_file=runtime/'config'/'controller.json'
    controller=json.loads(controller_file.read_text(encoding='utf-8-sig'))
    controller['application'].setdefault('services',{})['laya']={'executable':sys.executable,'args':[str(target/'server.py'),'--config',str(config_file)],
        'cwd':str(target),'enabled':True,'url':'http://127.0.0.1:31884','tokenFile':str(token)}
    controller_file.write_text(json.dumps(controller,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    installed=subprocess.check_output([sys.executable,'-m','pip','freeze'],text=True)
    (target/'requirements.lock.txt').write_text(installed,encoding='utf-8')
    print(json.dumps({'installed':str(target),'revision':REVISION,'files':len(hashes)}))


if __name__ == '__main__':
    main()
