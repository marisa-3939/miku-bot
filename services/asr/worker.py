"""One private CUDA inference worker; process exit releases its model allocations."""
import argparse
import json
import re
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', required=True)
    parser.add_argument('--device', default='cuda:0')
    options = parser.parse_args()
    protocol = sys.stdout
    protocol.reconfigure(encoding='utf-8')
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    sys.stdout = sys.stderr
    import torch
    from funasr import AutoModel
    if not options.device.startswith('cuda:') or not torch.cuda.is_available():
        raise RuntimeError('ASR_CUDA_UNAVAILABLE')
    model = AutoModel(model=options.model, device=options.device, disable_update=True)
    protocol.write(json.dumps({'ready': True}) + '\n')
    protocol.flush()
    for line in sys.stdin:
        try:
            request = json.loads(line)
            result = model.generate(input=request['file'], language='auto', use_itn=True,
                                    batch_size_s=0, disable_pbar=True)
            raw = ''.join(item.get('text', '') for item in result)
            tags = re.findall(r'<\|([^|]+)\|>', raw)
            text = re.sub(r'<\|[^|]+\|>', '', raw).strip()
            language = next((tag for tag in tags if tag in {'zh', 'en', 'yue', 'ja', 'ko', 'nospeech'}), 'unknown')
            if language == 'nospeech':
                text = ''
            value = {'text': text, 'language': language, 'tags': tags}
        except Exception as error:
            print(json.dumps({'event': 'inference_failed', 'error': type(error).__name__}), file=sys.stderr, flush=True)
            value = {'error': 'ASR_INFERENCE_FAILED'}
        protocol.write(json.dumps(value, ensure_ascii=True) + '\n')
        protocol.flush()


if __name__ == '__main__':
    main()
