"""Validate the December review ledger. Run from the repository root with full Git history."""
import argparse
from collections import Counter
import csv
from pathlib import Path
import re
import subprocess
from urllib.parse import unquote

BASE = '109c1ffafde80e408dbd3a21b70603cd7e9e2aba'
LEDGER = Path('docs/plans/document-review.csv')
FIELDS = ['batch', 'path', 'decision', 'evidence', 'successor', 'receipt']
FINISHED = {'verified', 'refactored', 'consolidated', 'removed'}
FIRST = {
    'README.md', 'docs/README.md', 'docs/MASTER_ROADMAP.md', 'docs/plans/README.md',
    'docs/api-routes-registry.md', 'server/api/strategy/README.md', 'tests/e2e/README.md',
    'docs/architecture/README.md', 'docs/architecture/DRIVER_SESSION_RULES.md',
    'docs/architecture/strategy-framework.md', 'docs/architecture/DB_SCHEMA.md',
    'docs/architecture/DATABASE_BOOTSTRAP.md',
}


def batch(path):
    if path.suffix.lower() != '.md':
        return 'assets'
    if str(path) in FIRST:
        return '1'
    parent = str(path.parent)
    top = path.parts[0]
    if parent in {'.', 'docs', 'docs/plans', 'docs/preflight'}:
        return '2'
    if parent == 'docs/architecture':
        return '3'
    if top in {'server', 'migrations', 'shared', 'schema', 'config'}:
        return '4'
    if top in {'client', 'tests', 'public'}:
        return '5'
    if top in {'platform-data', 'data'} or parent in {'docs/ai-tools', 'docs/research', 'docs/security', 'docs/superpowers/specs'}:
        return '6'
    return 'later'


def inventory():
    raw = subprocess.check_output(['git', 'ls-tree', '-rz', '--name-only', BASE])
    paths = (Path(name) for name in raw.decode().split('\0') if name)
    return {str(p): batch(p) for p in paths if p.suffix.lower() in {'.md', '.docx', '.pdf', '.html', '.txt'}}


def missing_links(path):
    """Triage inline relative paths only. Ignore fragments, external URLs and fenced examples."""
    fence = None
    for n, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
        marker = re.match(r'^ {0,3}(`{3,}|~{3,})', line)
        if marker and not fence:
            fence = marker[1]
            continue
        if fence:
            if line.strip().startswith(fence):
                fence = None
            continue
        for link in re.findall(r'\]\(([^)\s]+)', line):
            target = unquote(re.split('[#?]', link)[0].strip('<>'))
            if target and not re.match(r'^(?:/|[a-zA-Z][\w+.-]*:)', target) and not (path.parent / target).exists():
                yield f'{path}:{n} -> {target}'


def repo_file(name, under='.'):
    path = Path(name)
    return not path.is_absolute() and path.resolve().is_relative_to(Path(under).resolve()) and path.is_file()


def check(rows, expected, links):
    seen = set()
    totals, done, decisions = Counter(), Counter(), Counter()
    changed = 0
    for row in rows:
        name, group, decision = row['path'], row['batch'], row['decision']
        if None in row or None in row.values() or name in seen or expected.get(name) != group:
            raise ValueError(f'Duplicate, malformed or out-of-scope row: {name}')
        seen.add(name)
        totals[group] += 1
        if decision not in FINISHED | {'pending', 'blocked'}:
            raise ValueError(f'Invalid decision for {name}')
        if decision != 'pending' and not row['evidence'].strip():
            raise ValueError(f'Missing evidence or blocker for {name}')
        path = Path(name)
        if decision in {'consolidated', 'removed'}:
            receipt = row['receipt']
            if path.exists() or not repo_file(receipt, 'docs/architecture/removals'):
                raise ValueError(f'Check retirement and recovery receipt for {name}')
            if decision == 'consolidated' and not repo_file(row['successor']):
                raise ValueError(f'Missing surviving guide for {name}')
        elif not path.is_file():
            raise ValueError(f'Missing document without retirement evidence: {name}')
        if decision in FINISHED:
            done[group] += 1
            decisions[decision] += 1
            if group != 'assets' and decision != 'verified':
                changed += 1
        if links and path.is_file() and path.suffix.lower() == '.md':
            for issue in missing_links(path):
                print(issue)
    if missing := expected.keys() - seen:
        raise ValueError(f'Missing rows: {sorted(missing)}')
    print(' | '.join(f'{key} {done[key]}/{totals[key]}' for key in sorted(totals)))
    print('Decisions', dict(decisions))
    target = sum(count for key, count in totals.items() if key.isdigit())
    count = sum(done[key] for key in totals if key.isdigit())
    print(f'First review {count}/{target}   Baseline {len(expected)}')
    threshold = (len(expected) + 1) // 2
    print(f'Markdown paths refactored, consolidated or removed {changed}/{threshold}')
    return count == target and target >= threshold, changed >= threshold


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--links', action='store_true', help='list candidate missing local paths')
    parser.add_argument('--complete', action='store_true', help='fail until every first-review row is resolved')
    parser.add_argument('--changed-half', action='store_true', help='require substantive changes to half the baseline')
    options = parser.parse_args()
    with LEDGER.open(newline='', encoding='utf-8') as source:
        reader = csv.DictReader(source)
        if reader.fieldnames != FIELDS:
            raise SystemExit('Unexpected ledger columns')
        complete, changed_half = check(reader, inventory(), options.links)
    if options.complete and not complete:
        raise SystemExit('First review still open')
    if options.changed_half and not changed_half:
        raise SystemExit('Fewer than half the baseline paths have a recorded substantive change')
