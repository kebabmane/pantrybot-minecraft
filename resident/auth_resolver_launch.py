"""Launch a root-installed operational auth helper in the supported Hermes runtime."""
import ast
import json
from pathlib import Path
import subprocess

HERMES = 'hermes'
HELPER = Path('/usr/local/libexec/pantrybot-example/credential_snapshot.py')


def resolver_command(runtime, helper):
    if not isinstance(runtime, list) or len(runtime) != 4 or runtime[1:3] != ['-I', '-c']:
        raise ValueError('Unexpected supported runtime shape')
    if not isinstance(runtime[0], str) or not runtime[0].startswith('/') or not isinstance(runtime[-1], str):
        raise ValueError('Unexpected runtime executable')
    tree = ast.parse(runtime[-1])
    last = tree.body[-1] if tree.body else None
    call = last.value if isinstance(last, ast.Expr) else None
    if not (
        isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
        and isinstance(call.func.value, ast.Name) and call.func.value.id == 'runpy'
        and call.func.attr == 'run_module' and len(call.args) == 1
        and isinstance(call.args[0], ast.Constant) and call.args[0].value == 'hermes_cli.main'
        and len(call.keywords) in {1, 2}
        and all(k.arg in {'run_name', 'alter_sys'} and isinstance(k.value, ast.Constant) for k in call.keywords)
        and {k.arg: k.value.value for k in call.keywords}.get('run_name') == '__main__'
        and {k.arg: k.value.value for k in call.keywords}.get('alter_sys', True) is True
        and len({k.arg for k in call.keywords}) == len(call.keywords)
    ):
        raise ValueError('Unexpected runtime entrypoint')
    lines = runtime[-1].splitlines(keepends=True)
    offset = sum(len(line) for line in lines[:last.lineno - 1]) + last.col_offset
    prefix = runtime[-1][:offset]
    return runtime[:-1] + [prefix + 'runpy.run_path(' + repr(str(helper)) + ', run_name="__main__")']


def main():
    info = HELPER.stat()
    if info.st_uid != 0 or info.st_mode & 0o022 or HELPER.is_symlink():
        raise PermissionError('Operational helper must be root-owned and non-writable')
    runtime = json.loads(subprocess.check_output([HERMES, '--print-runtime-command'], text=True, timeout=15))
    subprocess.run(resolver_command(runtime, HELPER), check=True, timeout=50)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        raise SystemExit('Minecraft auth-runtime launch failed: ' + type(error).__name__) from None
