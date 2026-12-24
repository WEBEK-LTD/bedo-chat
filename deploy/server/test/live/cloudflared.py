"""Plays cloudflared on the server in the tests of the live site (D-76). The installer's own download of the real one is
tested with the trial; the tests never start that one, because it would put them on the internet. This one takes the
commands that bedo-live and its unit give, says what cloudflared says (2026.11), and asks the test's Cloudflare
(cloudflare.mjs). `run` starts connector.mjs, which keeps the connection, and tells systemd when it is there, which only the
unit's own process may do.

It is copied to /opt/bedo-live/cloudflared, with the way to Python in its first line."""
import json
import os
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.realpath(__file__))
HOME = os.environ.get('HOME', '/')
CERTIFICATE = os.path.join(HOME, '.cloudflared', 'cert.pem')


def say(text):
    print(text, file=sys.stderr, flush=True)


def ask(what, **body):
    request = urllib.request.Request('https://cloudflare.example.test/' + what, json.dumps(body).encode(), {'content-type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=20) as answer:
            return answer.status, json.loads(answer.read().decode())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read().decode())


def login():
    say('Please open the following URL and log in with your Cloudflare account:\n')
    say('https://dash.cloudflare.com/argotunnel?aud=&callback=https%3A%2F%2Flogin.cloudflareaccess.org%2Ftest%3D\n')
    say('Leave cloudflared running to download the cert automatically.')
    for _ in range(600):
        status, said = ask('login')
        if status == 200:
            break
        if status != 202:
            say('Failed to fetch resource')
            return 1
        time.sleep(0.5)
    os.makedirs(os.path.dirname(CERTIFICATE), mode=0o700)
    with open(os.open(CERTIFICATE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as file:
        file.write(said['certificate'])
    say('You have successfully logged in.\nIf you wish to copy your credentials to a server, they have been saved to:\n' + CERTIFICATE)
    return 0


def certificate():
    with open(CERTIFICATE) as file:
        return file.read()


def create(place, name):
    status, said = ask('tunnels', certificate=certificate(), name=name)
    if status != 200:
        say('failed to create tunnel: Create Tunnel API call failed: ' + said['error'])
        return 1
    with open(os.open(place, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400), 'w') as file:
        json.dump(said, file, separators=(',', ':'))
    print('Tunnel credentials written to %s. cloudflared chose this file based on where your origin certificate was found. Keep this file secret. To revoke these credentials, delete the tunnel.' % place)
    print('\nCreated tunnel %s with id %s' % (name, said['TunnelID']))
    return 0


def route(tunnel, hostname, overwrite):
    status, said = ask('records', certificate=certificate(), tunnel=tunnel, hostname=hostname, overwrite=overwrite)
    if status != 200:
        say('Failed to add route: code: 1003, reason: ' + said['error'])
        return 1
    say('INF Added CNAME %s which will route to this tunnel tunnelID=%s' % (hostname, said['id']))
    return 0


def run(config):
    child = subprocess.Popen([os.path.join(HERE, 'current', 'node'), os.path.join(HERE, 'test', 'connector.mjs'), config], stdout=subprocess.PIPE)
    # Told to stop, it finishes what it is doing. This program goes on until that is done.
    signal.signal(signal.SIGTERM, lambda *_: child.send_signal(signal.SIGTERM))
    if child.stdout.readline() == b'connected\n' and os.environ.get('NOTIFY_SOCKET'):
        there = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        there.sendto(b'READY=1', os.environ['NOTIFY_SOCKET'].replace('@', '\0', 1))
    return child.wait()


given = sys.argv[1:]
if given == ['tunnel', 'login']:
    sys.exit(login())
if given[:3] == ['tunnel', 'create', '--credentials-file'] and len(given) == 5:
    sys.exit(create(given[3], given[4]))
if given[:3] == ['tunnel', 'route', 'dns'] and len(given) in (5, 6):
    sys.exit(route(given[-2], given[-1], given[3] == '--overwrite-dns'))
if given[:2] == ['tunnel', '--config'] and given[3:] == ['--no-autoupdate', 'run']:
    sys.exit(run(given[2]))
say('The test does not know this command: ' + ' '.join(given))
sys.exit(64)
