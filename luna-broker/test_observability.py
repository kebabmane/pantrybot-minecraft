import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import broker


class AuditSinkTests(unittest.TestCase):
    def test_only_receipt_allowlist_persisted_and_rotated(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'OBS_AUDIT_ENABLED': '1'}), \
             patch.object(broker, 'Path', side_effect=lambda _: Path(tmp) / 'relay.jsonl'):
            secret = 'PRIVATE_PROMPT_DM_CREDENTIAL'
            broker.write_observability({'event': 'completed', 'model': 'gpt-6.1-sol', 'lane': 'plan',
                                        'seconds': 1.5, 'usage': {'input_tokens': 10, 'cached_tokens': 4,
                                                                 'private': secret}, 'prompt': secret})
            record = json.loads((Path(tmp) / 'relay.jsonl').read_text())
            self.assertEqual(record['usage'], {'input_tokens': 10, 'cached_tokens': 4})
            self.assertNotIn(secret, json.dumps(record))
            broker.write_observability({'event': 'relay_error', 'class': secret, 'message': secret})
            self.assertNotIn(secret, (Path(tmp) / 'relay.jsonl').read_text())
            (Path(tmp) / 'relay.jsonl').write_bytes(b'x' * (2 * 1024 * 1024))
            broker.write_observability({'event': 'response_error', 'message': secret})
            self.assertTrue((Path(tmp) / 'relay.1.jsonl').exists())
            self.assertEqual(json.loads((Path(tmp) / 'relay.jsonl').read_text())['event'], 'response_error')

    def test_unwritable_sink_does_not_raise(self):
        with patch.dict(os.environ, {'OBS_AUDIT_ENABLED': '1'}), \
             patch.object(broker, 'Path', side_effect=lambda _: Path('/no-such-audit-directory/relay.jsonl')):
            broker.write_observability({'event': 'completed', 'model': 'gpt-6.1-terra', 'usage': {}})


if __name__ == '__main__':
    unittest.main()
