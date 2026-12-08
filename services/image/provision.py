"""Install pinned CPU image features and official PP-OCRv6 Small models."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.request
import uuid
import venv

MODELS = {
    'det': ('PaddlePaddle/PP-OCRv6_small_det', '106c97591b235f607453300d9fc8c1cad1b25488'),
    'rec': ('PaddlePaddle/PP-OCRv6_small_rec', 'bd619643acac4b9650c040234da8d944476ee3f1'),
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', required=True)
    options = parser.parse_args()
    runtime = Path(options.runtime).resolve()
    source = Path(__file__).resolve().parent
    target = runtime / 'tools' / 'image-features'
    target.mkdir(parents=True, exist_ok=True)
    environment = target / 'python'
    python = environment / ('Scripts/python.exe' if sys.platform == 'win32' else 'bin/python')
    if not python.exists():
        venv.create(environment, with_pip=True)
    constraints = ['-c', str(source / 'requirements.lock.txt')] if (source / 'requirements.lock.txt').exists() else []
    subprocess.run([str(python), '-m', 'pip', 'install', '--disable-pip-version-check', *constraints,
                    '-r', str(source / 'requirements.txt')], check=True)
    files = []
    for kind, (repository, revision) in MODELS.items():
        model = target / kind
        model.mkdir(exist_ok=True)
        for name in ['inference.json', 'inference.pdiparams', 'inference.yml']:
            path = model / name
            urllib.request.urlretrieve(f'https://huggingface.co/{repository}/resolve/{revision}/{name}', path)
            files.append({'path': path.relative_to(target).as_posix(),
                          'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
    manifest = {'models': MODELS, 'files': files}
    (target / 'model-manifest.json').write_text(json.dumps(manifest, indent=2) + '\n', encoding='utf-8')
    credentials = runtime / 'credentials' / 'image-features-token.txt'
    credentials.parent.mkdir(parents=True, exist_ok=True)
    if not credentials.exists():
        credentials.write_text(uuid.uuid4().hex + uuid.uuid4().hex + '\n', encoding='utf-8')
    for name in ['server.py', 'requirements.txt', 'smoke.py']:
        shutil.copy2(source / name, target / name)
    with (target / 'installed-requirements.txt').open('w', encoding='utf-8') as handle:
        subprocess.run([str(python), '-m', 'pip', 'freeze'], stdout=handle, check=True)
    config = {'directory': str(target), 'tokenFile': str(credentials), 'port': 31886,
              'maximumBytes': 20971520, 'maximumPixels': 40000000, 'queueLimit': 8,
              'requestTimeoutSeconds': 120, 'cpuThreads': 2}
    configuration = runtime / 'config' / 'image-features.json'
    configuration.parent.mkdir(parents=True, exist_ok=True)
    configuration.write_text(json.dumps(config, indent=2) + '\n', encoding='utf-8')
    service = {'executable': str(python), 'args': [str(target / 'server.py'), '--config', str(configuration)],
               'cwd': str(target), 'enabled': True, 'url': 'http://127.0.0.1:31886', 'tokenFile': str(credentials)}
    patch = runtime / 'config' / 'image-features.service.json'
    patch.write_text(json.dumps(service, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'installed': str(target), 'serviceConfiguration': str(patch),
                      'manifestSha256': hashlib.sha256(json.dumps(manifest, sort_keys=True).encode()).hexdigest()}))


if __name__ == '__main__':
    main()
