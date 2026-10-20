#!/usr/bin/env python3
"""Create a deterministic, source-only distribution. No dependencies/build output."""
from pathlib import Path
import argparse, hashlib, json, zipfile

ROOT = Path(__file__).resolve().parents[1]
EXCLUDED = {'.git', 'node_modules', 'target', 'dist', 'playwright-report', 'test-results', '__pycache__'}
DENIED_SUFFIXES = {'.log', '.sqlite', '.db', '.pyc', '.exe', '.msi', '.dmg', '.deb', '.rpm'}

def allowed(path):
    rel = path.relative_to(ROOT)
    return not any(p in EXCLUDED for p in rel.parts) and not path.name.startswith('.env') and (path.suffix not in DENIED_SUFFIXES or (rel.parts[0] == 'evidence' and path.suffix == '.log')) and path.name not in {'.DS_Store'} and not path.is_symlink()

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--output', type=Path, default=ROOT.parent / 'deliverables' / 'shixu-todo-source.zip')
    args = ap.parse_args()
    output = args.output.resolve()
    if ROOT in output.parents:
        raise SystemExit('Output must be outside source root to avoid self-inclusion.')
    output.parent.mkdir(parents=True, exist_ok=True)
    paths = sorted(p for p in ROOT.rglob('*') if p.is_file() and allowed(p))
    if not paths or not any(p.name == 'package.json' for p in paths):
        raise SystemExit('Source package is incomplete.')
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in paths:
            info = zipfile.ZipInfo('shixu-todo/' + path.relative_to(ROOT).as_posix(), date_time=(2026, 10, 13, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            archive.writestr(info, path.read_bytes())
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    result = {'file': output.name, 'bytes': output.stat().st_size, 'sha256': digest, 'files': len(paths)}
    output.with_suffix('.zip.sha256').write_text(f'{digest}  {output.name}\n')
    print(json.dumps(result, ensure_ascii=False, indent=2))

if __name__ == '__main__':
    main()
