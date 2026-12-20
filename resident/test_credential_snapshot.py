import base64
import json
from pathlib import Path
import tempfile
import unittest

from credential_snapshot import publish_snapshot


def fake_credential(now=1000, endpoint='https://chatgpt.com/backend-api/codex', ttl=3600):
    claims = {'exp': now + ttl, 'https://api.openai.com/auth': {'chatgpt_account_id': 'synthetic-account'}}
    body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=')
    return {'api_key': 'synthetic.' + body + '.signature', 'base_url': endpoint}


class SnapshotTests(unittest.TestCase):
    def test_snapshot_is_access_only_and_private(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); token = root / 'client.token'; token.write_text('synthetic-client-token-32-characters')
            token.chmod(0o600)
            dest = root / 'relay'
            calls = []
            def resolver(**kwargs):
                calls.append(kwargs)
                return fake_credential()
            result = publish_snapshot(resolver, dest, token, now=1000)
            self.assertTrue((dest / 'credential.json').exists(), 'snapshot was not published')
            saved = json.loads((dest / 'credential.json').read_text())
            self.assertEqual(set(saved), {'access_token', 'account_id', 'client_token'})
            self.assertEqual(saved['client_token'], token.read_text())
            self.assertEqual((dest / 'credential.json').stat().st_mode & 0o777, 0o600)
            self.assertEqual(dest.stat().st_mode & 0o777, 0o700)
            self.assertEqual(calls, [{'read_only': False, 'refresh_if_expiring': True, 'refresh_skew_seconds': 300}])
            self.assertEqual(result, {'refreshed': True})


    def test_rotation_is_atomic_and_does_not_export_refresh_token(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); root.chmod(0o700)
            token = root / 'client.token'; token.write_text('synthetic-client-token-32-characters'); token.chmod(0o600)
            dest = root / 'relay'
            publish_snapshot(lambda **_: fake_credential(ttl=3600), dest, token, now=1000)
            old_inode = (dest / 'credential.json').stat().st_ino
            def rotated(**_):
                data = fake_credential(ttl=7200); data['refresh_token'] = 'synthetic-refresh-never-export'
                return data
            publish_snapshot(rotated, dest, token, now=1000)
            self.assertNotEqual((dest / 'credential.json').stat().st_ino, old_inode)
            self.assertNotIn('synthetic-refresh', (dest / 'credential.json').read_text())
            self.assertEqual(list(dest.iterdir()), [dest / 'credential.json'])

    def test_bad_or_expiring_provider_does_not_replace_last_good_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); token = root / 'client.token'; token.write_text('synthetic-client-token-32-characters'); token.chmod(0o600)
            dest = root / 'relay'
            publish_snapshot(lambda **_: fake_credential(), dest, token, now=1000)
            good = (dest / 'credential.json').read_bytes()
            for bad in [fake_credential(endpoint='https://api.openai.com/v1'), fake_credential(ttl=30)]:
                with self.assertRaises(ValueError):
                    publish_snapshot(lambda **_: bad, dest, token, now=1000)
                self.assertEqual((dest / 'credential.json').read_bytes(), good)

    def test_shared_or_symlink_secret_paths_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); token = root / 'client.token'; token.write_text('synthetic-client-token-32-characters'); token.chmod(0o644)
            with self.assertRaises(PermissionError):
                publish_snapshot(lambda **_: fake_credential(), root / 'relay', token, now=1000)
            token.chmod(0o600); link = root / 'link'; link.symlink_to(token)
            with self.assertRaises(OSError):
                publish_snapshot(lambda **_: fake_credential(), root / 'relay', link, now=1000)
            other = root / 'other'; other.mkdir(); target = root / 'bad-relay'; target.symlink_to(other)
            with self.assertRaises(PermissionError):
                publish_snapshot(lambda **_: fake_credential(), target, token, now=1000)


if __name__ == '__main__': unittest.main()
