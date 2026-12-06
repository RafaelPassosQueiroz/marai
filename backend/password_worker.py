"""Private password RPC without the HTTP application or its dependencies."""
from workers import DurableObject
from app.passwords import hasher, verify_password


class PasswordKdf(DurableObject):
    async def hash(self, password: str) -> str:
        return hasher.hash(password)

    async def verify_password(self, encoded_hash: str, password: str) -> bool:
        return verify_password(encoded_hash, password)
