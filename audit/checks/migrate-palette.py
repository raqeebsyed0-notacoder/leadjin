#!/usr/bin/env python3
"""Rewrite legacy Tailwind palette utilities onto the semantic token utilities.

    python3 audit/checks/migrate-palette.py            # dry run
    python3 audit/checks/migrate-palette.py --apply    # write

The mapping is one table: every palette family becomes a semantic role, every
shade becomes a strength (solid / soft / strong). The result uses only
var(--token) values, so check-tokens passes and both themes follow.
"""
import re, sys, pathlib

SRC = pathlib.Path('/home/euphoria/euphoria-v2/work/leadjin/main-ci/app/src')
APPLY = '--apply' in sys.argv

ROLE = {
    'emerald': 'success', 'green': 'success', 'teal': 'success', 'lime': 'success',
    'red': 'danger', 'rose': 'danger', 'pink': 'danger',
    'amber': 'warning', 'yellow': 'warning', 'orange': 'warning',
    'blue': 'info', 'sky': 'info', 'cyan': 'info',
    'violet': 'accent', 'purple': 'accent', 'indigo': 'accent', 'fuchsia': 'accent',
    'zinc': 'neutral', 'gray': 'neutral', 'grey': 'neutral', 'slate': 'neutral',
    'neutral': 'neutral', 'stone': 'neutral',
}
FAMILIES = '|'.join(ROLE)
TOKEN = re.compile(rf'\b(bg|text|border|ring|from|via|to|fill|stroke|shadow|divide|outline|decoration|placeholder|accent)-({FAMILIES})-(\d{{2,3}})(/(\d{{1,3}}))?\b')

def strength(prefix, shade, alpha):
    shade = int(shade)
    if alpha is not None:
        return 'soft'
    if prefix in ('bg', 'fill', 'stroke'):
        return 'solid' if shade >= 300 else 'soft'
    if prefix in ('border', 'divide', 'outline', 'ring'):
        return 'soft' if shade <= 300 else 'solid'
    if prefix == 'text':
        return 'strong' if shade >= 600 else ('soft' if shade <= 300 else 'solid')
    return 'solid'

def repl(m):
    prefix, family, shade, _, alpha = m.group(1), m.group(2), m.group(3), m.group(4), m.group(5)
    role = ROLE[family]
    s = strength(prefix, shade, alpha)
    if prefix == 'text':
        return f'u-text-{role}' + ('-strong' if s == 'strong' else ('-soft' if s == 'soft' else ''))
    if prefix in ('bg',):
        return f'u-bg-{role}' + ('-soft' if s == 'soft' else '')
    if prefix in ('border', 'divide', 'outline'):
        return f'u-border-{role}' + ('-soft' if s == 'soft' else '')
    if prefix == 'ring':
        return f'u-ring-{role}'
    if prefix in ('from', 'via', 'to'):
        return f'u-grad-{role}'
    if prefix in ('fill', 'stroke'):
        return f'u-{prefix}-{role}'
    if prefix == 'shadow':
        return f'u-shadow-{role}'
    if prefix == 'decoration':
        return f'u-text-{role}'
    if prefix == 'placeholder':
        return f'u-text-{role}-soft'
    if prefix == 'accent':
        return f'u-text-{role}'
    return m.group(0)

total = 0
changed_files = []
for f in SRC.rglob('*'):
    if f.suffix not in ('.tsx', '.ts') or 'node_modules' in str(f):
        continue
    text = f.read_text()
    new, n = TOKEN.subn(repl, text)
    if n:
        total += n
        changed_files.append((str(f.relative_to(SRC)), n))
        if APPLY:
            f.write_text(new)

for name, n in sorted(changed_files, key=lambda x: -x[1]):
    print(f'{n:5}  {name}')
print(f'{"APPLIED" if APPLY else "DRY RUN"}: {total} utilities in {len(changed_files)} files')
