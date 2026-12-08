"""One serialized native Higgs CUDA engine; RAM suspension never runs model layers on CPU."""
import ctypes as C
import hashlib
import json
import os
from pathlib import Path
import sys

import numpy as np
import soundfile as sf


class Result(C.Structure):
    _fields_ = [('sample_rate', C.c_int32), ('channels', C.c_int32),
                ('sample_count', C.c_size_t), ('samples', C.POINTER(C.c_float)), ('error', C.c_char_p)]


PROGRESS = C.CFUNCTYPE(None, C.c_int32, C.c_int32, C.c_char_p, C.c_void_p)


def digest(path):
    value = hashlib.sha256()
    with open(path, 'rb') as stream:
        for block in iter(lambda: stream.read(8 << 20), b''):
            value.update(block)
    return value.hexdigest()


class NativeFailure(RuntimeError):
    """The native ABI exposes a runtime status; the Python owner adds the failing operation."""
    def __init__(self, code, detail):
        self.code = code
        super().__init__(code + ': ' + detail)


class Native:
    """C ABI calls and host caches belong exclusively to this worker's input loop."""
    def __init__(self, config):
        self.config = config
        library = Path(config['library'])
        if digest(library) != config['engineSha256'] or digest(Path(config['model']) / 'q4_k_m.gguf') != config['modelSha256']:
            raise ValueError('TTS_ASSET_MISMATCH')
        self.paths = [os.add_dll_directory(str(library.parent)), os.add_dll_directory(config['cudaDirectory'])]
        os.environ['HIGGS_TOKEN_CACHE_DIR'] = config['tokenCacheDirectory']
        self.dll = C.CDLL(str(library))
        def bind(name, args, result):
            function = getattr(self.dll, 'audiocpp_' + name)
            function.argtypes, function.restype = args, result
            return function
        P, S, I = C.c_void_p, C.c_char_p, C.c_int32
        self.create = bind('create', [], P)
        self.destroy = bind('destroy', [P], None)
        self.load_model = bind('load_model', [P, S, I, I, I, S, S], I)
        self.suspend_model = bind('suspend', [P, C.c_uint64], I)
        self.cache_status = bind('cache_status', [], S)
        self.last_error = bind('last_error', [P], S)
        self.clone = bind('generate_voice_clone', [P, S, S, S, S, PROGRESS, P, C.POINTER(Result)], I)
        self.free = bind('free_result', [C.POINTER(Result)], None)
        self.handle = self.create()
        if not self.handle:
            raise RuntimeError('TTS_ENGINE_FAILED')

    def check(self, value, code):
        if value:
            raise NativeFailure(code, (self.last_error(self.handle) or b'Native CUDA operation failed').decode(errors='replace'))

    def status(self):
        return json.loads(self.cache_status())

    def load(self):
        self.check(self.load_model(self.handle, self.config['model'].encode(), 2, self.config['gpu'], 4, b'native', b'{}'), 'TTS_LOAD_FAILED')
        return self.status()

    def suspend(self):
        budget = max(0, int(self.config['cacheBudgetGiB'] * 2**30) - (16 << 20))
        self.check(self.suspend_model(self.handle, budget), 'TTS_SUSPEND_FAILED')
        return self.status()

    def generate(self, text, inference, path, prepare=False):
        options = {**inference, 'keep_runtime_cache': False, 'reference_cache_path': self.config['referenceCache'],
                   'reference_cache_disabled': False, 'prepare_reference_only': prepare}
        if options.get('seed') == -1:
            del options['seed']
        result = Result()
        callback = PROGRESS(lambda *_args: None)
        try:
            self.check(self.clone(self.handle, text.encode(), self.config['referenceAudio'].encode(),
                                  self.config['referenceText'].encode(), json.dumps(options).encode(), callback, None, C.byref(result)), 'TTS_INFERENCE_FAILED')
            if not prepare:
                if not result.sample_count or result.channels != 1 or result.sample_rate <= 0:
                    raise RuntimeError('TTS_EMPTY_AUDIO')
                samples = np.ctypeslib.as_array(result.samples, shape=(result.sample_count,)).copy()
                if not np.isfinite(samples).all():
                    raise RuntimeError('TTS_INVALID_AUDIO')
                sf.write(path, samples, result.sample_rate, subtype='PCM_16')
        finally:
            self.free(C.byref(result))
        return self.status()


def main():
    sys.stdin.reconfigure(encoding='utf-8', errors='strict')
    config = json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig'))
    # Native diagnostics may use printf; keep the JSON protocol on a separate descriptor.
    wire = os.fdopen(os.dup(1), 'w', encoding='utf-8', buffering=1)
    os.dup2(2, 1)
    engine = Native(config)
    print(json.dumps({'ready': True}), file=wire)
    try:
        for line in sys.stdin:
            try:
                request = json.loads(line)
                command = request['command']
                if command == 'load':
                    result = engine.load()
                elif command == 'suspend':
                    result = engine.suspend()
                elif command == 'synthesize':
                    if not Path(config['referenceCache']).is_file():
                        engine.generate('prepare', {}, '', prepare=True)
                    result = engine.generate(request['text'], request['inference'], request['path'])
                else:
                    raise ValueError('TTS_WORKER_COMMAND')
                print(json.dumps({'result': result}), file=wire)
            except Exception as error:
                print(str(error), file=sys.stderr, flush=True)
                code = error.code if isinstance(error, NativeFailure) else 'TTS_HOST_MEMORY_EXHAUSTED' if isinstance(error, MemoryError) else 'TTS_INFERENCE_FAILED'
                print(json.dumps({'error': code}), file=wire)
    finally:
        engine.destroy(engine.handle)


if __name__ == '__main__':
    main()
