#!/usr/bin/env python3
"""Create stable server secrets once; never print them or replace existing secrets."""
import os
import secrets
from pathlib import Path

root = Path('/opt/haevn/shared/secrets')
target = root / 'runtime.env'
template = root / 'runtime.env.seed'
if target.exists():
    raise SystemExit('Runtime environment already exists; refusing replacement.')
text = template.read_text()
text = text.replace('REPLACE_WITH_STABLE_RANDOM_SECRET_AT_LEAST_32_CHARACTERS', secrets.token_hex(32), 1)
text = text.replace('REPLACE_WITH_STABLE_RANDOM_SECRET_AT_LEAST_32_CHARACTERS', secrets.token_hex(32), 1)
fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w') as output:
    output.write(text)
template.unlink()
print('HAEVN runtime environment created with stable random secrets.')
