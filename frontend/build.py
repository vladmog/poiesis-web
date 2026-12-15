"""Build a self-contained static site, including the browser Python runtime."""
import concurrent.futures
import hashlib
import json
from pathlib import Path
import shutil
import sys
from urllib.request import urlopen
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = Path(sys.argv[1]).resolve()
OUT.mkdir(exist_ok=True, parents=True)
VENDOR = OUT / 'runtime'
VENDOR.mkdir(exist_ok=True)
BASE = 'https://cdn.jsdelivr.net/pyodide/v0.28.3/full/'


def download(url, name, digest=None):
    path = VENDOR / name
    if path.exists() and digest and hashlib.sha256(path.read_bytes()).hexdigest() == digest:
        return
    data = urlopen(url, timeout=90).read()
    if digest and hashlib.sha256(data).hexdigest() != digest:
        raise ValueError('Checksum mismatch: ' + name)
    path.write_bytes(data)


download(BASE+'pyodide-lock.json', 'pyodide-lock.json')
lock = json.loads((VENDOR/'pyodide-lock.json').read_text())['packages']
packages = set()


def add(name):
    name = name.replace("_", "-")
    if name in packages:
        return
    packages.add(name)
    for dep in lock[name]['depends']:
        add(dep)


for name in 'pydantic shapely pillow pillow-heif fonttools numpy sqlite3 anyio httpx'.split():
    add(name)
downloads = [(BASE+n,n,None) for n in ('pyodide.js','pyodide.asm.js','pyodide.asm.wasm','python_stdlib.zip')]
for name in sorted(packages):
    pkg=lock[name]
    downloads.append((BASE+pkg['file_name'],pkg['file_name'],pkg['sha256']))
pure = []
for name, version in [('fastapi','0.115.12'),('starlette','0.46.2'),('python-multipart','0.0.20'),('svgelements','1.9.6')]:
    meta=json.load(urlopen(f'https://pypi.org/pypi/{name}/{version}/json'))
    wheel=next(w for w in meta['urls'] if w['filename'].endswith('none-any.whl'))
    pure.append(wheel['filename'])
    downloads.append((wheel['url'],wheel['filename'],wheel['digests']['sha256']))
with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
    list(pool.map(lambda args: download(*args), downloads))
(VENDOR/'pure.json').write_text(json.dumps(pure))
shutil.copytree(ROOT/'poiesis/static', OUT/'static', dirs_exist_ok=True)
shutil.copytree(ROOT/'web-plotter', OUT/'usb', dirs_exist_ok=True)
for name in ['boot.js','worker.js','usb.js','bridge.py','sw.js']:
    shutil.copyfile(HERE/name,OUT/name)
html=(ROOT/'poiesis/static/index.html').read_text().replace('<script type="module" src="/static/app.js"></script>', '')
html = html.replace('<!-- browser-startup -->', (HERE/'startup.html').read_text())
(OUT/'index.html').write_text(html)
with ZipFile(OUT/'studio.zip','w', ZIP_DEFLATED) as archive:
    archive.write(HERE/'browser_device.py','browser_device.py')
    for pattern in ['poiesis/**/*.py','poiesis/static/fonts/*','poiesis/static/*.json','poiesis/static/*.stl','generators/**/*.py','data/fonts/*.jhf','axidraw_conf.py','program_starter.py']:
        for p in sorted(ROOT.glob(pattern)):
            archive.write(p,p.relative_to(ROOT))
print('Static Studio built at',OUT)

# Project Pages mounts this site below /<repository>/. Rewrite only Studio
# resource URLs in our published assets; WASM filesystem paths remain local.
if len(sys.argv) > 2:
    import re
    base = sys.argv[2].strip('/')
    if not re.fullmatch(r'[a-zA-Z0-9_-]+', base):
        raise ValueError('Expected a repository name for the Pages base path')
    resource = re.compile(r"""(?<=["'`(])/(?:static/|usb/|runtime/|api/|(?:boot\.js|usb\.js|worker\.js|sw\.js|bridge\.py|studio\.zip)(?=["'`]))""")
    for asset in OUT.rglob('*'):
        if asset.suffix in {'.html','.js','.mjs','.css'} and VENDOR not in asset.parents and asset.name != 'sw.js':
            text=asset.read_text()
            asset.write_text(resource.sub(lambda match: '/'+base+match.group(), text))
(OUT/'.nojekyll').touch()
