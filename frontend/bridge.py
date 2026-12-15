import os
import sys
import json
import anyio.to_thread
import httpx

# Python already runs in a dedicated browser worker. WASM has no native thread pool.
async def inline_worker(func, *args, **kwargs):
    return func(*args)
anyio.to_thread.run_sync = inline_worker
sys.path.insert(0, '/studio')
os.environ['POIESIS_HELVETICA']='/studio/poiesis/static/fonts/Silkscreen-Regular.ttf'
from poiesis.server import create_app

application=create_app(mock=True)
client=httpx.AsyncClient(transport=httpx.ASGITransport(app=application),base_url='http://studio.localhost')

async def request(method, url, headers, body):
    if url.split('?')[0] == '/api/plan' and body:
        options=json.loads(body)
        options['estimate']=False
        body=json.dumps(options).encode()
    if url.split('?')[0] in {'/api/connect','/api/plot','/api/plot/optimize'}:
        return 409, {'content-type':'application/json'}, b'{"detail":"Open Plot on the canvas to connect your AxiDraw."}'
    reply=await client.request(method,url,headers=headers,content=body)
    return reply.status_code, dict(reply.headers), reply.content
