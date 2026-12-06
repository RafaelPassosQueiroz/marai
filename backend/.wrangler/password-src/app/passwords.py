"""Password primitives shared by local authentication and the isolated KDF Worker."""
import base64
import hmac
import sys

IS_WORKER = sys.platform == "emscripten"


class LazyPasswordHasher:
    def hash(self, password):
        from argon2 import PasswordHasher
        return PasswordHasher().hash(password)

    def verify(self, encoded_hash, password):
        from argon2 import PasswordHasher
        return PasswordHasher().verify(encoded_hash, password)

    encoding = "utf-8"


if IS_WORKER:
    hasher = LazyPasswordHasher()
else:
    from argon2 import PasswordHasher
    hasher = PasswordHasher()


def _verify_serial_argon2(encoded_hash: str, password: str, params) -> bool:
    from argon2.low_level import core, ffi, lib

    def decode_phc(value: str) -> bytes:
        return base64.b64decode(value + "=" * (-len(value) % 4), validate=True)

    salt, expected = map(decode_phc, encoded_hash.split("$")[-2:])
    password_bytes = password.encode(hasher.encoding)
    salt_buffer = ffi.new("uint8_t[]", salt)
    password_buffer = ffi.new("uint8_t[]", password_bytes)
    output = ffi.new("uint8_t[]", len(expected))
    # The stored lane count is part of the hash. Only the number of native
    # threads is reduced so Pyodide can process those lanes sequentially.
    context = ffi.new(
        "argon2_context *",
        {
            "out": output,
            "outlen": len(expected),
            "pwd": password_buffer,
            "pwdlen": len(password_bytes),
            "salt": salt_buffer,
            "saltlen": len(salt),
            "t_cost": params.time_cost,
            "m_cost": params.memory_cost,
            "lanes": params.parallelism,
            "threads": 1,
            "version": params.version,
            "flags": lib.ARGON2_FLAG_CLEAR_PASSWORD,
        },
    )
    return core(context, params.type.value) == lib.ARGON2_OK and hmac.compare_digest(
        bytes(ffi.buffer(output)), expected
    )


def verify_password(encoded_hash: str, password: str, *, serial: bool = IS_WORKER) -> bool:
    from argon2 import extract_parameters
    from argon2.exceptions import InvalidHashError, VerificationError
    try:
        if serial:
            params = extract_parameters(encoded_hash)
            if params.parallelism > 1:
                return _verify_serial_argon2(encoded_hash, password, params)
        return hasher.verify(encoded_hash, password)
    except (VerificationError, InvalidHashError, ValueError, OverflowError):
        return False


