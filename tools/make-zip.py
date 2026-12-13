#!/usr/bin/env python3
"""Blackout-ops.zip banao aur verify karo.

Har change ke baad:
    python3 tools/make-zip.py

Ye script:
  - project files (git/node/artifacts/test-results ke bina) zip karti hai
  - mp-server/data/ (server ka rank/XP data) kabhi ship nahi karti
  - zip ke andar har file ka md5 source se compare karti hai
  - mismatch / extra / missing mile to exit code 1 deti hai
"""
import hashlib
import pathlib
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'Blackout-ops.zip'
SKIP_DIRS = {'.git', '.freecode', 'node_modules', 'artifacts', 'test-results', '__pycache__'}
SKIP_FILES = {'Blackout-ops.zip', '.freecode-source-ready'}
# Server-side runtime data — local ranks/XP ship nahi hone chahiye.
SKIP_PREFIX = ('mp-server/data/', 'tools/login-ui-test.js', 'tools/mock-firebase.js',
               'tools/lobby-demo-test.js', 'tools/lobby-layout-test.js',
               'tools/lobby-mapsync-test.js', 'tools/daily-test.js', 'tools/daily-ui-test.js',
               'tools/store-test.js', 'tools/store-ui-test.js', 'tools/gen-store.py',
               'tools/lobby-offline-test.js', 'tools/lobby-mpdeck-test.js',
               'tools/icon-audit-test.js', 'tools/mp-match-test.js',
               'tools/voice-scope-test.js', 'tools/landscape-test.js',
               'tools/voice-team-test.js', 'tools/device-fallback-test.js', 'tools/friends-cloud-test.js', 'tools/friends-ui-test.js')


def main() -> int:
    root = ROOT
    keep = []
    for p in sorted(root.rglob('*')):
        if not p.is_file():
            continue
        rel = p.relative_to(root).as_posix()
        if set(p.relative_to(root).parts) & SKIP_DIRS:
            continue
        if p.name in SKIP_FILES or rel.startswith(SKIP_PREFIX):
            continue
        keep.append(rel)

    with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED) as z:
        for rel in keep:
            z.write(root / rel, rel)

    with zipfile.ZipFile(OUT) as z:
        names = z.namelist()
        bad = [n for n in names
               if hashlib.md5(z.read(n)).hexdigest() != hashlib.md5((root / n).read_bytes()).hexdigest()]
        extra = [n for n in names if n not in keep]
        missing = [n for n in keep if n not in names]
        data = [n for n in names if n.startswith(SKIP_PREFIX)]

    print(f'ZIP {len(names)} files, {OUT.stat().st_size / 1024:.0f} KB')
    print('mismatch:', bad or 'none', '| extra:', extra or 'none',
          '| missing:', missing or 'none', '| data leak:', data or 'none')
    return 1 if (bad or extra or missing or data) else 0


if __name__ == '__main__':
    sys.exit(main())
