"""GPU-only Laya worker; token budgeting keeps the current message before older context."""
import argparse
import contextlib
import gc
import json
import sys
import time


class GpuOnlyError(Exception):
    """A device guard that cannot enter the library's RuntimeError CPU fallback."""


def require_gpu(agent, module):
    if agent.device.type != 'cuda' or any(value.device.type != 'cuda' for value in [*module.parameters(), *module.buffers()]):
        raise GpuOnlyError('LAYA_GPU_REQUIRED')


def main():
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8')
    sys.stderr.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', required=True)
    parser.add_argument('--device', required=True)
    options = parser.parse_args()
    with contextlib.redirect_stdout(sys.stderr):
        import torch
        import laya
        if not options.device.startswith('cuda:') or not torch.cuda.is_available():
            raise RuntimeError('LAYA_CUDA_REQUIRED')
    agent = None
    runtime = None

    def gpu_only(module, inputs):
        require_gpu(agent, module)

    def statistics():
        # Count shared tensor storage once, including non-parameter model buffers.
        storages = {value.untyped_storage().data_ptr(): value.untyped_storage().nbytes()
                    for value in [*agent.model.parameters(), *agent.model.buffers()]}
        size = sum(storages.values())
        return {'model_bytes': size, 'weight_cache_bytes': size if agent.device.type == 'cpu' else 0,
                'cudaAllocatedBytes': torch.cuda.memory_allocated(), 'cudaReservedBytes': torch.cuda.memory_reserved()}

    def load():
        nonlocal agent, runtime
        with contextlib.redirect_stdout(sys.stderr):
            if agent is None:
                agent = laya.load(options.model, device=options.device, backend='eager')
                if agent.device.type != 'cuda':
                    raise GpuOnlyError('LAYA_GPU_REQUIRED')
                agent.model.register_forward_pre_hook(gpu_only)
                runtime = (agent.device, agent.dtype, agent.amp_enabled)
            elif agent.device.type != 'cuda':
                agent.model.to(runtime[0]).eval()
                agent.device, agent.dtype, agent.amp_enabled = runtime
            torch.cuda.synchronize()
        gpu_only(agent.model, None)
        return statistics()

    def suspend():
        torch.cuda.synchronize()
        agent.model.to('cpu')
        agent.device = torch.device('cpu')
        torch.clear_autocast_cache()
        # cuBLAS keeps allocator-backed workspaces outside Python Tensor ownership.
        clear_workspaces = getattr(torch._C, '_cuda_clearCublasWorkspaces', None)
        if clear_workspaces:
            clear_workspaces()
        gc.collect()
        torch.cuda.empty_cache()
        value = statistics()
        if value['cudaAllocatedBytes']:
            raise GpuOnlyError('LAYA_SUSPEND_INCOMPLETE')
        return value

    print(json.dumps({'ready': True}), flush=True)
    for line in sys.stdin:
        try:
            request = json.loads(line)
            command = request.get('command')
            if command in ('load', 'suspend'):
                value = load() if command == 'load' else suspend()
                print(json.dumps({'result': value}), flush=True)
                continue
            legacy = command is None
            if legacy:
                load()
            elif command == 'judge':
                request = request['input']
            else:
                raise ValueError('LAYA_WORKER_COMMAND')
            gpu_only(agent.model, None)
            preprocessing = time.monotonic()
            from laya.common import build_head, state_room
            budget = min(8192, int(request['maxTokens']))
            questions = json.loads(request['options'])
            if set(questions) != {'quality', 'intent', 'quiet'}:
                raise ValueError('LAYA_QUESTION_KEYS')
            tokenizer = agent.tok
            def tokens(text):
                return tokenizer.encode(text, add_special_tokens=False)
            head_limit = agent.cfg.get('head_max_len', 256)
            heads = {}
            room = budget
            for key, question in questions.items():
                if question['type'] != 'choice':
                    raise ValueError('LAYA_CHOICE_REQUIRED')
                internal = agent._to_internal(question)
                # Widen only the instruction budget; options may never be silently cut.
                needed = len(tokens('choice question: '+question['instructions'])) + sum(len(tokens(' '+k+': '+v))+1 for k,v in question['criteria'].items()) + 16
                head_limit = max(head_limit, needed)
            for key, question in questions.items():
                internal = agent._to_internal(question)
                ids, markers, stats = build_head(tokenizer, internal, head_limit)
                if any(len(tokens(' '+k+': '+v)) > 48 for k,v in question['criteria'].items()):
                    raise ValueError('LAYA_OPTION_TOO_LONG')
                heads[key] = {'tokens':len(ids), 'instructionTokens':len(tokens(question['instructions'])), 'options':stats}
                room = min(room, state_room(tokenizer, internal, budget, head_limit))
            prefix = '【控制器事实与触发说明】\n'+request['instruction']+'\n【当前待处理批次】\n'
            fixed = prefix+request['current']
            if len(tokens(fixed)) > room:
                raise ValueError('LAYA_CURRENT_BATCH_OVER_BUDGET')
            history = []
            for message in reversed(request['history']):
                candidate = [message, *history]
                if len(tokens(fixed+'\n【近期对话】\n'+'\n'.join(candidate))) > room:
                    break
                history = candidate
            state = fixed+'\n【近期对话】\n'+'\n'.join(history)
            summary_ids = tokens(request['summary'])
            available = max(0, room-len(tokens(state+'\n【摘要】\n'))-4)
            summary = tokenizer.decode(summary_ids[:available])
            if summary:
                state += '\n【摘要】\n'+summary
            if len(tokens(state)) > room:
                raise ValueError('LAYA_STATE_OVER_BUDGET')
            start = time.monotonic()
            preprocess_ms = (start-preprocessing)*1000
            with contextlib.redirect_stdout(sys.stderr):
                result = agent.predict(state, questions, lang='zh', max_len=budget, head_max_len=head_limit)
            distributions = {}
            for key, question in questions.items():
                values = result['answers'][key]['probabilities']
                if set(values) != set(question['criteria']) or any(not 0 <= v <= 1 for v in values.values()) or abs(sum(values.values())-1) > .002:
                    raise ValueError('LAYA_DISTRIBUTION_INVALID')
                distributions[key] = values
            quiet = distributions.pop('quiet')
            quiet_ms = quiet_milliseconds(quiet)
            value = {**distributions, 'quietMs': quiet_ms, 'evidence': {'scoringVersion':3, 'quietProbabilities':quiet, 'model':'laya-multilingual','device':options.device,
                'milliseconds':(time.monotonic()-start)*1000,'historyKept':len(history),'historyDropped':len(request['history'])-len(history),
                'timings': {'preprocessMs': preprocess_ms, 'predictMs': (time.monotonic()-start)*1000},
                'currentTruncated':False,'summaryTokens':len(tokens(summary)), 'summaryDroppedTokens':len(summary_ids)-len(tokens(summary)),
                'heads':heads,'headLimit':head_limit,'stateTokens':len(tokens(state)),'stateRoom':room,'state':state,'questions':questions,'result':result}}
            print(json.dumps(value if legacy else {'result': value}, ensure_ascii=False), flush=True)
        except Exception as error:
            print(json.dumps({'error': type(error).__name__ + ':' + str(error)[:300]}), flush=True)


def quiet_milliseconds(probabilities):
    """Convert the six validated choices to an integer delay without sampling."""
    keys = ['zero', 'one', 'two', 'three', 'four', 'five']
    if set(probabilities) != set(keys):
        raise ValueError('LAYA_QUIET_KEYS')
    values = list(probabilities.values())
    if any(not isinstance(v, (int, float)) or isinstance(v, bool) or not 0 <= v <= 1 for v in values) or abs(sum(values)-1) > .002:
        raise ValueError('LAYA_QUIET_DISTRIBUTION')
    return min(5000, max(0, int(sum(i*1000*probabilities[key] for i,key in enumerate(keys))+.5)))


if __name__ == '__main__':
    main()
