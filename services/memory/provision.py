"""Provision a private vector runtime from pinned official artifacts without editing controller data."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.request
import uuid
import zipfile


def json_url(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={'user-agent': 'miku-memory-installer'}), timeout=60) as response:
        return json.load(response)


def download(url, destination, expected=None):
    destination.parent.mkdir(parents=True, exist_ok=True)
    if destination.exists() and (not expected or hashlib.file_digest(destination.open('rb'), 'sha256').hexdigest() == expected):
        return
    print('Downloading ' + destination.name, flush=True)
    temporary = destination.with_suffix(destination.suffix + '.partial')
    with urllib.request.urlopen(urllib.request.Request(url, headers={'user-agent': 'miku-memory-installer'}), timeout=180) as response, temporary.open('wb') as output:
        shutil.copyfileobj(response, output, 1024 * 1024)
    actual = hashlib.file_digest(temporary.open('rb'), 'sha256').hexdigest()
    if expected and actual != expected:
        raise ValueError('Artifact hash mismatch: ' + destination.name)
    temporary.replace(destination)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', required=True)
    parser.add_argument('--llama-release', default='b11901')
    options = parser.parse_args()
    runtime = Path(options.runtime).resolve()
    tools = runtime / 'tools' / 'event-memory'
    tools.mkdir(parents=True, exist_ok=True)
    shutil.copy2(Path(__file__).parent.parent/'gpu/gpu_pressure.py', tools/'gpu_pressure.py')
    downloads = tools / 'downloads'
    binary = tools / 'llama'
    binary.mkdir(exist_ok=True)
    release = json_url('https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/' + options.llama_release)
    names = [f'llama-{options.llama_release}-bin-win-cuda-12.4-x64.zip', 'cudart-llama-bin-win-cuda-12.4-x64.zip']
    artifacts = []
    for name in names:
        asset = next(asset for asset in release['assets'] if asset['name'] == name)
        expected = asset.get('digest', '').removeprefix('sha256:') or None
        archive = downloads / name
        download(asset['browser_download_url'], archive, expected)
        artifacts.append({'name': name, 'sha256': hashlib.file_digest(archive.open('rb'), 'sha256').hexdigest()})
        with zipfile.ZipFile(archive) as package:
            for member in package.infolist():
                target = (binary / member.filename).resolve()
                if not target.is_relative_to(binary):
                    raise ValueError('Unsafe artifact archive')
            package.extractall(binary)
    servers = list(binary.rglob('llama-server.exe'))
    quantizers = list(binary.rglob('llama-quantize.exe'))
    if len(servers) != 1 or len(quantizers) != 1:
        raise ValueError('Expected one server and quantizer')
    server, quantizer = servers[0], quantizers[0]
    model_info = json_url('https://huggingface.co/api/models/Qwen/Qwen3-Embedding-0.6B-GGUF?blobs=true')
    original = 'Qwen3-Embedding-0.6B-f16.gguf'
    original_info = next(item for item in model_info['siblings'] if item['rfilename'] == original)
    expected_model = original_info['lfs']['sha256']
    f16 = downloads / original
    download(f'https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/{model_info["sha"]}/{original}', f16, expected_model)
    model = tools / 'Qwen3-Embedding-0.6B-Q5_K_M.gguf'
    if not model.exists():
        subprocess.run([str(quantizer), str(f16), str(model), 'Q5_K_M'], check=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    model_hash = hashlib.file_digest(model.open('rb'), 'sha256').hexdigest()
    venv = tools / 'python'
    python = venv / 'Scripts' / 'python.exe'
    if not python.exists():
        subprocess.run([sys.executable, '-m', 'venv', str(venv)], check=True)
    source = Path(__file__).resolve().parent
    subprocess.run([str(python), '-m', 'pip', 'install', '--disable-pip-version-check', '-r', str(source / 'requirements.txt')], check=True)
    shutil.copy2(source / 'server.py', tools / 'server.py')
    credentials = runtime / 'credentials' / 'memory-vector-token.txt'
    if not credentials.exists():
        credentials.write_text(uuid.uuid4().hex + uuid.uuid4().hex, encoding='utf-8')
    config = {'database': str(runtime / 'data' / 'memory-vectors.sqlite'), 'model': str(model), 'modelSha256': model_hash,
              'llamaServer': str(server), 'tokenFile': str(credentials), 'port': 31882, 'idleSeconds': 300}
    configuration = runtime / 'config' / 'memory-vectors.json'
    configuration.write_text(json.dumps(config, indent=2) + '\n', encoding='utf-8')
    (tools / 'model-manifest.json').write_text(json.dumps({'source': 'Qwen/Qwen3-Embedding-0.6B-GGUF', 'revision': model_info['sha'],
        'sourceSha256': expected_model, 'quantization': 'Q5_K_M', 'modelSha256': model_hash, 'llamaRelease': options.llama_release,
        'artifacts': artifacts}, indent=2) + '\n', encoding='utf-8')
    patch = {'executable': str(python), 'args': [str(tools / 'server.py'), '--config', str(configuration)],
        'cwd': str(tools), 'enabled': True, 'url': 'http://127.0.0.1:31882', 'tokenFile': str(credentials)}
    (runtime / 'config' / 'memory-vectors.service.json').write_text(json.dumps(patch, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'installed': str(tools), 'serviceConfiguration': str(runtime / 'config' / 'memory-vectors.service.json'),
                      'modelSha256': model_hash}), flush=True)


if __name__ == '__main__':
    main()
