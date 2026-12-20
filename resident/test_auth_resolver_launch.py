from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from auth_resolver_launch import resolver_command


class LauncherTests(unittest.TestCase):
    def test_reuses_supported_isolated_runtime_without_starting_chat(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); done = root / 'done'
            helper = root / 'helper.py'; helper.write_text('from pathlib import Path\nPath(' + repr(str(done)) + ').write_text("operational helper ran")\n')
            runtime = [sys.executable, '-I', '-c', 'import runpy; runpy.run_module("hermes_cli.main", run_name="__main__", alter_sys=True)']
            command = resolver_command(runtime, helper)
            subprocess.run(command, check=True, timeout=5)
            self.assertTrue(done.exists(), 'isolated helper was not executed')
            self.assertEqual(command[:3], [sys.executable, '-I', '-c'])

    def test_unexpected_runtime_shape_is_not_executed(self):
        for runtime in [[sys.executable, '-c', 'print("unexpected")'], [sys.executable, '-I', '-c', 'import runpy; runpy.run_module("other")']]:
            with self.assertRaises(ValueError): resolver_command(runtime, Path('/synthetic/helper.py'))


if __name__ == '__main__': unittest.main()
