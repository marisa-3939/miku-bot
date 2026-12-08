"""Install a pinned, self-contained native Higgs service without changing the controller configuration."""
import argparse
import hashlib
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import sys

MODEL_SHA256 = 'a6c8a9b5c8c72965865988c6ef411d32446aeb0df730f59e7bd4a3e801cea3a1'
ENGINE_SHA256 = 'c8d640c43ae942ede782b00aa0c9c36b1e2f9358b036080f5b2106d344ba95f8'
REFERENCE_TEXT = '浜松へようこそ。ここは、音楽の街。そして、ボーカロイドが生まれた場所。音楽と関わりの深いこの街を、ゆっくり楽しんでいってね。'


def digest(path):
    value = hashlib.sha256()
    with open(path,'rb') as stream:
        for block in iter(lambda:stream.read(8 << 20),b''):
            value.update(block)
    return value.hexdigest()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime',required=True)
    parser.add_argument('--source',required=True)
    parser.add_argument('--reference',required=True)
    parser.add_argument('--cuda-directory',default=r'C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v12.6\bin')
    args = parser.parse_args()
    runtime, source = Path(args.runtime).resolve(), Path(args.source).resolve()
    target = runtime/'tools'/'higgs-tts'
    target.mkdir(parents=True,exist_ok=True)
    for name in ('model','engine','voice','temporary','token-cache'):
        (target/name).mkdir(exist_ok=True)
    assets = [(source/'native-src/build/windows-cuda-release/bin/audiocpp_engine.dll',target/'engine/audiocpp_engine.dll',ENGINE_SHA256),
              (source/'runtime/models/higgs-q4_k_m/q4_k_m.gguf',target/'model/q4_k_m.gguf',MODEL_SHA256)]
    for original,destination,expected in assets:
        if digest(original) != expected:
            raise ValueError('Source asset checksum mismatch: '+original.name)
        if not destination.exists() or digest(destination) != expected:
            shutil.copy2(original,destination)
        if digest(destination) != expected:
            raise ValueError('Installed asset checksum mismatch: '+destination.name)
    for original in (source/'runtime/models/higgs-q4_k_m').iterdir():
        if original.is_file() and original.suffix != '.gguf':
            shutil.copy2(original,target/'model'/original.name)
    shutil.copy2(source/'native-src/LICENSE',target/'engine/LICENSE')
    reference = Path(args.reference).resolve()
    shutil.copy2(reference,target/'voice/reference.mp3')
    # Preserve the experiment's exact resampling algorithm in a short-lived CPU process.
    normalized = target/'voice/reference.wav'
    subprocess.run([sys.executable,'-c',
        "import soundfile as sf,torch,torchaudio.functional as F,sys; a,r=sf.read(sys.argv[1],dtype='float32',always_2d=True); a=torch.from_numpy(a.mean(axis=1)); a=F.resample(a,r,24000) if r!=24000 else a; sf.write(sys.argv[2],a.numpy(),24000,subtype='PCM_16')",
        str(reference),str(normalized)],check=True,creationflags=subprocess.CREATE_NO_WINDOW if sys.platform=='win32' else 0)
    key = hashlib.sha256((digest(normalized)+REFERENCE_TEXT+MODEL_SHA256+ENGINE_SHA256).encode()).hexdigest()
    reference_cache = target/'voice'/(key+'.hspkcache')
    previous = source/'runtime/voices/ja.json'
    if previous.exists():
        voice = json.loads(previous.read_text(encoding='utf-8'))
        if voice['transcript']==REFERENCE_TEXT and voice['model_sha256']==MODEL_SHA256 and voice['engine_sha256']==ENGINE_SHA256 and digest(voice['audio'])==digest(normalized):
            shutil.copy2(voice['cache'],reference_cache)
    code = Path(__file__).parent
    for name in ('server.py','worker.py','requirements.txt','smoke.py'):
        if (code/name).exists():
            shutil.copy2(code/name,target/name)
    shutil.copy2(code.parent/'gpu/gpu_pressure.py',target/'gpu_pressure.py')
    python = target/'.venv/Scripts/python.exe'
    if not python.exists():
        subprocess.run([sys.executable,'-m','venv',str(target/'.venv')],check=True)
    subprocess.run([str(python),'-m','pip','install','-r',str(target/'requirements.txt')],check=True)
    credentials = runtime/'credentials/tts-token.txt'
    credentials.parent.mkdir(parents=True,exist_ok=True)
    if not credentials.exists():
        credentials.write_text(secrets.token_urlsafe(48)+'\n',encoding='utf-8')
    config = {'model':str(target/'model'),'library':str(target/'engine/audiocpp_engine.dll'),
        'modelSha256':MODEL_SHA256,'engineSha256':ENGINE_SHA256,'cudaDirectory':str(Path(args.cuda_directory).resolve()),
        'referenceAudio':str(normalized),'referenceCache':str(reference_cache),'referenceText':REFERENCE_TEXT,
        'referenceSha256':digest(reference),'tokenFile':str(credentials),'tokenCacheDirectory':str(target/'token-cache'),
        'temporaryDirectory':str(target/'temporary'),'gpu':0,'cacheBudgetGiB':3,'port':31885,
        'ramPressureRatio':.9,'minimumAvailableGiB':4,'idleSeconds':300,'pressureWaitSeconds':20,
        'queueLimit':32,'requestTimeoutSeconds':120,'monitorSeconds':1,'stopTimeoutSeconds':10,
        'pressureGrowthMiB':512,'pressureGrowthSeconds':3,'pressureMemoryRatio':.9,
        'pressureUtilization':90,'pressureUtilizationSeconds':5}
    file = runtime/'config/higgs-tts.json'
    file.parent.mkdir(parents=True,exist_ok=True)
    file.write_text(json.dumps(config,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    service = {'executable':str(python),'args':[str(target/'server.py'),'--config',str(file)],'cwd':str(target),
               'enabled':True,'url':'http://127.0.0.1:31885','tokenFile':str(credentials)}
    (runtime/'config/higgs-tts.service.json').write_text(json.dumps(service,indent=2)+'\n',encoding='utf-8')
    manifest = {'engineSha256':ENGINE_SHA256,'modelSha256':MODEL_SHA256,'referenceSha256':digest(reference),
        'nativeBase':'0c08ea8cff951533f36971f4c487c6f11173e509','whisperRevision':'6fc7c33b4c3a2cec83e4b65abd5e96a890480375',
        'build':'CUDA 12.6 / MSVC 14.41 / sm_89','referenceCacheImported':reference_cache.exists()}
    (target/'asset-manifest.json').write_text(json.dumps(manifest,indent=2)+'\n')
    with (target/'installed-requirements.txt').open('w') as output:
        subprocess.run([str(python),'-m','pip','freeze'],check=True,stdout=output)
    print(json.dumps({'installed':str(target),'serviceConfiguration':str(runtime/'config/higgs-tts.service.json'),'referenceCacheImported':reference_cache.exists()}))


if __name__ == '__main__':
    main()
