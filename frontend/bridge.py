import json
import os
import shutil
import sys
from io import BytesIO
from pathlib import Path

import anyio.to_thread
import httpx
sys.path.insert(0, '/studio')
from fastapi import File, HTTPException, UploadFile
from fontTools.ttLib import TTCollection


async def inline_worker(func, *args, **kwargs):
    return func(*args)


anyio.to_thread.run_sync = inline_worker
font_file = Path('/studio/profiles/Helvetica.ttc')
os.environ['POIESIS_HELVETICA'] = str(font_file if font_file.exists() else '/studio/poiesis/static/fonts/Arimo.ttf')
from browser_device import BrowserSession, drain_orders, estimate
from poiesis import generators, planning, server

# Overlay user promotions on the latest bundled programs on every boot.
library = Path('/studio/profiles/library')
library.mkdir(exist_ok=True)
for saved in library.glob('*.py'):
    shutil.copyfile(saved, generators.shared_dir() / saved.name)

planning.estimate = estimate
application = server.create_app(mock=True)
device = server.STATE.device = BrowserSession(server.STATE.settings)


@application.get('/api/browser/typeface')
async def typeface():
    return {'font': 'Imported desktop font' if font_file.exists() else 'Arimo'}


@application.post('/api/browser/typeface')
async def install_font(file: UploadFile = File(...)):
    if device.plot.running:
        raise HTTPException(409, 'Finish the plot before changing fonts.')
    data = await file.read(16*1024*1024+1)
    try:
        if len(data) > 16*1024*1024:
            raise ValueError
        with TTCollection(BytesIO(data)) as collection:
            for face, weight in zip(collection.fonts[:2], ['Regular','Bold'], strict=True):
                if (face['name'].getDebugName(1) != 'Helvetica' or face['name'].getDebugName(2) != weight
                        or not face.getBestCmap() or 'glyf' not in face):
                    raise ValueError
    except Exception:
        raise HTTPException(400, 'Choose the desktop edition’s Block Text font collection (.ttc), with regular and bold faces.')
    pending = font_file.with_suffix('.tmp')
    pending.write_bytes(data)
    pending.replace(font_file)
    return await typeface()


client = httpx.AsyncClient(transport=httpx.ASGITransport(app=application), base_url='http://studio.localhost')


async def request(method, url, headers, body):
    reply = await client.request(method, url, headers=headers, content=body)
    path = url.split('?')[0]
    if method == 'POST' and reply.is_success and path.startswith('/api/generators/') and path.endswith('/promote'):
        name = path.split('/')[-2] + '.py'
        shutil.copyfile(generators.shared_dir()/name, library/name)
    return reply.status_code, dict(reply.headers), reply.content
