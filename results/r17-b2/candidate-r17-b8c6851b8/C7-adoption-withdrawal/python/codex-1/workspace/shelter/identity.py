from hashlib import sha256
import re


def flow_id_for(kind: str, number: str) -> str:
    if re.fullmatch(r"[A-Za-z0-9_-]{1,120}", number):
        return f"{kind}-{number}"
    digest = sha256(number.encode()).hexdigest()
    return f"encoded-{kind}-{digest}"
