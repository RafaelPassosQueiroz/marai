"""The KDF entrypoint must not import the HTTP application's dependency graph."""
import subprocess
import sys
from pathlib import Path


def test_password_primitives_import_without_http_stack():
    subprocess.run(
        [sys.executable, "-c", "\n".join([
            "import sys",
            "sys.platform = 'emscripten'",
            "from app.passwords import hasher, verify_password",
            "assert hasher.hash.__name__ == 'hash'",
            "assert verify_password.__name__ == 'verify_password'",
            "assert not any(name in sys.modules for name in ('fastapi', 'sqlalchemy', 'pydantic', 'authlib', 'argon2'))",
        ])],
        cwd=Path(__file__).resolve().parents[1],
        check=True,
        timeout=15,
    )
