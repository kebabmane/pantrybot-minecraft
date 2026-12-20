"""Access-only snapshot publisher for the trusted host auth boundary.

Unit tests run only in containers. Production invokes this installed operational
helper inside the supported installed Hermes runtime, not a project virtualenv.
Neither the game container nor the relay receives the master/refresh credential.
"""
import base64
import json
import os
from pathlib import Path
import re
import tempfile
import time


def publish_snapshot(resolver, directory, token_path, *, now=None):
    now = time.time() if now is None else now
    token_path = Path(token_path)
    fd = os.open(token_path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as source:
        if os.fstat(source.fileno()).st_mode & 0o077:
            raise PermissionError('Client-token permissions are too broad')
        client_token = source.read(256).removesuffix('\n')
    if not re.fullmatch(r'[A-Za-z0-9_-]{32,128}', client_token):
        raise ValueError('Invalid client token')
    credential = resolver(read_only=False, refresh_if_expiring=True, refresh_skew_seconds=300)
    if credential.get('base_url', '').rstrip('/') != 'https://chatgpt.com/backend-api/codex':
        raise ValueError('Refusing an unexpected model credential destination')
    access = credential['api_key']
    encoded = access.split('.')[1]
    claims = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
    if not isinstance(claims.get('exp'), (int, float)) or claims['exp'] <= now + 90:
        raise ValueError('Model access expires too soon')
    account = (claims.get('https://api.openai.com/auth') or {}).get('chatgpt_account_id')
    if not isinstance(account, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', account):
        raise ValueError('Invalid model account')
    directory = Path(directory)
    if directory.is_symlink():
        raise PermissionError('Refusing a symlink credential directory')
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.stat()
    if info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise PermissionError('Credential directory must be owner-only')
    payload = {'access_token': access, 'account_id': account, 'client_token': client_token}
    fd, temporary = tempfile.mkstemp(prefix='.credential-', dir=directory)
    try:
        with os.fdopen(fd, 'w') as output:
            json.dump(payload, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, directory / 'credential.json')
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return {'refreshed': True}


def main():
    from hermes_cli.auth_codex import resolve_codex_runtime_credentials
    publish_snapshot(
        resolve_codex_runtime_credentials,
        '/run/pantrybot-example-relay',
        '/var/lib/pantrybot-example/secrets/relay-client.token',
    )


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        # Exception bodies from an auth library can contain sensitive material.
        raise SystemExit('Minecraft credential snapshot failed: ' + type(error).__name__) from None
