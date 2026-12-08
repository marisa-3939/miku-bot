"""Install an isolated, pinned SenseVoiceSmall service without changing controller enablement."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import uuid
import venv


MODEL_REVISION = '3847d57b6bdf2dd8875cb1508d2af43d80a16bf7'


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', required=True)
    parser.add_argument('--ffmpeg', default=shutil.which('ffmpeg'))
    parser.add_argument('--maximum-bytes', type=int, default=20 * 1024 * 1024)
    options = parser.parse_args()
    if not options.ffmpeg or not Path(options.ffmpeg).is_file():
        raise ValueError('Install FFmpeg or specify --ffmpeg with its absolute executable path')
    runtime = Path(options.runtime).resolve()
    source = Path(__file__).resolve().parent
    target = runtime / 'tools' / 'sensevoice-asr'
    target.mkdir(parents=True, exist_ok=True)
    shutil.copy2(Path(__file__).parent.parent/'gpu/gpu_pressure.py', target/'gpu_pressure.py')
    environment = target / 'python'
    python = environment / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python')
    if not python.exists():
        venv.create(environment, with_pip=True)
    def run(*args):
        subprocess.run([str(python), *args], check=True)
    run('-m', 'pip', 'install', '--disable-pip-version-check', 'torch==2.6.0', 'torchaudio==2.6.0',
        '--index-url', 'https://download.pytorch.org/whl/cu124')
    constraints = ['-c', str(source / 'requirements.lock.txt')] if (source / 'requirements.lock.txt').exists() else []
    run('-m', 'pip', 'install', '--disable-pip-version-check', *constraints, '-r', str(source / 'requirements.txt'))
    model = target / 'model'
    code = "from huggingface_hub import snapshot_download; snapshot_download(repo_id='FunAudioLLM/SenseVoiceSmall', revision=" + repr(MODEL_REVISION) + ", local_dir=" + repr(str(model)) + ", allow_patterns=['*.pt','*.mvn','*.model','*.yaml','*.json','example/*.mp3'])"
    run('-c', code)
    files = []
    for path in sorted(model.rglob('*')):
        if path.is_file() and '.cache' not in path.parts:
            with path.open('rb') as handle:
                files.append({'path': path.relative_to(model).as_posix(), 'sha256': hashlib.file_digest(handle, 'sha256').hexdigest()})
    digest = hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()
    manifest = target / 'model-manifest.json'
    manifest.write_text(json.dumps({'repository': 'FunAudioLLM/SenseVoiceSmall', 'revision': MODEL_REVISION,
                                    'files': files}, indent=2) + '\n', encoding='utf-8')
    for name in ['server.py', 'worker.py', 'requirements.txt', 'requirements.lock.txt', 'smoke.py']:
        shutil.copy2(source / name, target / name)
    credentials = runtime / 'credentials' / 'asr-token.txt'
    credentials.parent.mkdir(parents=True, exist_ok=True)
    if not credentials.exists():
        with credentials.open('x', encoding='utf-8') as handle:
            handle.write(uuid.uuid4().hex + uuid.uuid4().hex + '\n')
    config = {'model': str(model), 'manifest': str(manifest), 'modelSha256': digest,
              'tokenFile': str(credentials), 'ffmpeg': str(Path(options.ffmpeg).resolve()),
              'temporaryDirectory': str(target / 'temporary'), 'maximumBytes': options.maximum_bytes,
              'port': 31883, 'idleSeconds': 300, 'queueLimit': 32, 'maximumSeconds': 300,
              'requestTimeoutSeconds': 120, 'gpu': 0, 'pressureGrowthMiB': 512, 'pressureGrowthSeconds': 3,
              'pressureMemoryRatio': .9, 'pressureUtilization': 90, 'pressureUtilizationSeconds': 5}
    configuration = runtime / 'config' / 'sensevoice-asr.json'
    configuration.parent.mkdir(parents=True, exist_ok=True)
    configuration.write_text(json.dumps(config, indent=2) + '\n', encoding='utf-8')
    service = {'executable': str(python), 'args': [str(target / 'server.py'), '--config', str(configuration)],
               'cwd': str(target), 'enabled': True, 'url': 'http://127.0.0.1:31883', 'tokenFile': str(credentials)}
    patch = runtime / 'config' / 'sensevoice-asr.service.json'
    patch.write_text(json.dumps(service, indent=2) + '\n', encoding='utf-8')
    with (target / 'installed-requirements.txt').open('w', encoding='utf-8') as handle:
        subprocess.run([str(python), '-m', 'pip', 'freeze'], stdout=handle, check=True)
    print(json.dumps({'installed': str(target), 'modelSha256': digest, 'serviceConfiguration': str(patch)}))


if __name__ == '__main__':
    main()
