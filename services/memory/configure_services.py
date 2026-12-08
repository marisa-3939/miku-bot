"""Generate supervised service settings and rotate the retired OneBot credential locally."""
import argparse
import datetime
import json
from pathlib import Path
import shutil
import uuid


def write(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--runtime', required=True)
    options = parser.parse_args()
    runtime = Path(options.runtime).resolve()
    shell = runtime / 'napcat-v4.18.38' / 'shell'
    config_dir = shell / 'napcat' / 'config'
    onebots = list(config_dir.glob('onebot11_*.json'))
    if len(onebots) != 1:
        raise ValueError('Select a single installed NapCat account before configuration')
    timestamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    backup = runtime / 'config' / ('event-memory-services-backup-' + timestamp)
    backup.mkdir()
    onebot = json.loads(onebots[0].read_text(encoding='utf-8-sig'))
    webui_path = config_dir / 'webui.json'
    webui = json.loads(webui_path.read_text(encoding='utf-8-sig'))
    for path in [onebots[0], webui_path, runtime / 'config' / 'controller.json']:
        shutil.copy2(path, backup / path.name)
    credentials = runtime / 'credentials'
    credentials.mkdir(exist_ok=True)
    token = uuid.uuid4().hex + uuid.uuid4().hex
    token_file = credentials / 'napcat-onebot-token.txt'
    token_file.write_text(token, encoding='utf-8')
    webui_token_file = credentials / 'napcat-webui-token.txt'
    webui_token_file.write_text(webui['token'], encoding='utf-8')
    network = onebot.setdefault('network', {})
    for client in network.get('websocketClients', []):
        client['enable'] = False
        client['token'] = token
    servers = [item for item in network.get('websocketServers', []) if item.get('name') != 'miku-event-memory']
    servers.append({'name': 'miku-event-memory', 'enable': True, 'host': '127.0.0.1', 'port': 31011,
                    'messagePostFormat': 'array', 'reportSelfMessage': False, 'token': token,
                    'enableForcePushEvent': True, 'debug': False, 'heartInterval': 30000})
    network['websocketServers'] = servers
    write(onebots[0], onebot)
    webui['host'] = '127.0.0.1'
    write(webui_path, webui)
    profile = runtime / 'napcat-profile'
    for part in ['AppData/Roaming', 'AppData/Local', 'Documents', 'Temp']:
        (profile / part).mkdir(parents=True, exist_ok=True)
    service = {'executable': str(shell / 'node.exe'), 'args': [str(shell / 'index.js'), '--qq', onebots[0].stem.removeprefix('onebot11_')],
               'cwd': str(shell), 'profileDirectory': str(profile), 'enabled': True,
               'webuiURL': 'http://127.0.0.1:' + str(webui['port']), 'webuiTokenFile': str(webui_token_file),
               'onebotURL': 'ws://127.0.0.1:31011', 'onebotTokenFile': str(token_file)}
    services = {'napcat': service, 'vectors': json.loads((runtime / 'config' / 'memory-vectors.service.json').read_text(encoding='utf-8'))}
    write(runtime / 'config' / 'event-memory.services.json', services)
    print(json.dumps({'configuration': str(runtime / 'config' / 'event-memory.services.json'),
                      'backup': str(backup), 'onebotCredentialRotated': True}), flush=True)


if __name__ == '__main__':
    main()
