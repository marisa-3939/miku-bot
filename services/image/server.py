"""Private bounded CPU image hashing and OCR; never accepts remote URLs or paths."""
import argparse
import concurrent.futures
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def normalize_image(data, maximum_pixels):
    from PIL import Image, ImageOps
    with Image.open(io.BytesIO(data)) as original:
        if original.width * original.height > maximum_pixels:
            raise ValueError('IMAGE_PIXELS')
        if getattr(original, 'n_frames', 1) > 1:
            raise ValueError('IMAGE_ANIMATED')
        image = ImageOps.exif_transpose(original).convert('RGBA')
        background = Image.new('RGBA', image.size, 'white')
        return Image.alpha_composite(background, image).convert('RGB')


class Features:
    def __init__(self, config):
        self.config = config
        self.ocr = None
        directory = Path(config['directory'])
        manifest = json.loads((directory / 'model-manifest.json').read_text(encoding='utf-8'))
        for item in manifest['files']:
            if hashlib.sha256((directory / item['path']).read_bytes()).hexdigest() != item['sha256']:
                raise ValueError('IMAGE_MODEL_CHANGED')
        self.version = 'imagehash-dct-white-nfc-v1:' + hashlib.sha256(
            json.dumps(manifest, sort_keys=True).encode()).hexdigest()

    def extract(self, data, mode):
        import imagehash
        image = normalize_image(data, self.config['maximumPixels'])
        result = {'version': self.version, 'phash64': str(imagehash.phash(image, hash_size=8))}
        if mode == 'hash64':
            return result
        result['phash256'] = str(imagehash.phash(image, hash_size=16))
        if self.ocr is None:
            os.environ['PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK'] = 'True'
            from paddleocr import PaddleOCR
            directory = Path(self.config['directory'])
            self.ocr = PaddleOCR(text_detection_model_name='PP-OCRv6_small_det',
                                 text_recognition_model_name='PP-OCRv6_small_rec',
                                 text_detection_model_dir=str(directory / 'det'),
                                 text_recognition_model_dir=str(directory / 'rec'),
                                 use_doc_orientation_classify=False, use_doc_unwarping=False,
                                 use_textline_orientation=False, device='cpu', enable_mkldnn=False,
                                 cpu_threads=self.config['cpuThreads'], text_rec_score_thresh=0.0)
        import numpy as np
        prediction = list(self.ocr.predict(np.asarray(image)))[0]
        texts = list(prediction['rec_texts'])
        scores = list(prediction['rec_scores'])
        result['ocr'] = {'blocks': [{'text': text, 'confidence': float(score)} for text, score in zip(texts, scores)],
                         'detected': len(prediction['dt_polys'])}
        return result


def serve(config):
    for key in ['maximumBytes', 'maximumPixels', 'queueLimit', 'requestTimeoutSeconds', 'cpuThreads', 'port']:
        if not isinstance(config.get(key), int) or config[key] <= 0:
            raise ValueError('IMAGE_CONFIG_' + key)
    if config['port'] > 65535 or not Path(config['directory']).is_absolute() or not Path(config['tokenFile']).is_absolute():
        raise ValueError('IMAGE_CONFIG_LOCATION')
    features = Features(config)
    token = Path(config['tokenFile']).read_text(encoding='utf-8').strip()
    if not token or len(token) > 4096 or '\r' in token or '\n' in token:
        raise ValueError('IMAGE_CONFIG_TOKEN')
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=1)
    slots = threading.BoundedSemaphore(config['queueLimit'])
    state = {'pending': 0, 'completed': 0, 'error': None, 'stopping': False}
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def send_json(self, status, value):
            data = json.dumps(value, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass  # The bounded owned computation still settles before shutdown.

        def authorized(self):
            if not hmac.compare_digest(self.headers.get('Authorization', ''), f'Bearer {token}'):
                self.send_json(401, {'error': 'IMAGE_UNAUTHORIZED'})
                return False
            return True

        def do_GET(self):
            if not self.authorized():
                return
            if self.path != '/status':
                self.send_json(404, {'error': 'IMAGE_ROUTE'})
                return
            with lock:
                self.send_json(200, {**state, 'queue': state['pending'], 'version': features.version, 'device': 'cpu',
                                     'model': 'PP-OCRv6 Small', 'loaded': features.ocr is not None})

        def do_POST(self):
            if not self.authorized():
                return
            if self.path == '/shutdown':
                with lock:
                    state['stopping'] = True
                self.send_json(200, {'status': 'stopping'})
                threading.Thread(target=server.shutdown, daemon=True).start()
                return
            modes = {'/v1/images/features?mode=hash64': 'hash64', '/v1/images/features?mode=full': 'full'}
            if self.path not in modes:
                self.send_json(404, {'error': 'IMAGE_ROUTE'})
                return
            try:
                size = int(self.headers.get('Content-Length', '0'))
            except ValueError:
                size = 0
            if not 0 < size <= config['maximumBytes']:
                self.send_json(413, {'error': 'IMAGE_SIZE'})
                return
            with lock:
                if state['stopping'] or not slots.acquire(blocking=False):
                    self.send_json(503, {'error': 'IMAGE_QUEUE_FULL'})
                    return
                state['pending'] += 1
            future = None
            try:
                self.connection.settimeout(config['requestTimeoutSeconds'])
                data = self.rfile.read(size)
                if len(data) != size:
                    raise ValueError('IMAGE_INCOMPLETE')
                def work():
                    try:
                        result = features.extract(data, modes[self.path])
                        with lock:
                            state['completed'] += 1
                            state['error'] = None
                        return result
                    except Exception:
                        with lock:
                            state['error'] = 'IMAGE_FEATURES_FAILED'
                        raise
                    finally:
                        with lock:
                            state['pending'] -= 1
                        slots.release()
                future = executor.submit(work)
                self.send_json(200, future.result(timeout=config['requestTimeoutSeconds']))
            except Exception as error:
                if future is None:
                    with lock:
                        state['pending'] -= 1
                    slots.release()
                print(json.dumps({'error': 'IMAGE_FEATURES_FAILED', 'cause': type(error).__name__}), flush=True)
                self.send_json(503, {'error': 'IMAGE_FEATURES_FAILED'})

    server = ThreadingHTTPServer(('127.0.0.1', config['port']), Handler)
    try:
        server.serve_forever()
    finally:
        executor.shutdown(wait=True, cancel_futures=False)
        server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    options = parser.parse_args()
    serve(json.loads(Path(options.config).read_text(encoding='utf-8')))
