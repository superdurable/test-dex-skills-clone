import asyncio
import hashlib
import fcntl
import json
import os
import sqlite3
import sys
from datetime import timedelta
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowNotFoundError, FlowStatus,
                 IdReusePolicy, LongPollTimeoutError, PullWorkerOptions, Registry,
                 StartFlowOptions, WorkerOptions, open_blob_cache)
from meter_flow import DONE, LEAK, MeterReadingFlow, Reading

def reading_flow_id(meter, seq):
    key = json.dumps([meter, seq], ensure_ascii=False, separators=(',', ':')).encode()
    return 'reading-' + hashlib.sha256(key).hexdigest()

class Controller:
    def __init__(self, db, client, flow):
        self.db, self.client, self.flow = db, client, flow
        self.tasks = {}

    def kick(self, meter):
        if meter not in self.tasks:
            self.tasks[meter] = asyncio.create_task(self.drain(meter))

    def accept(self, data):
        meter, seq, volume = data['meter_id'], data['sequence'], data['volume']
        if not isinstance(meter, str) or not meter or type(seq) is not int or not -(2**63) <= seq < 2**63 or type(volume) not in (int, float) or not 0 <= volume < float('inf'):
            raise ValueError('meter_id must be nonempty, sequence an integer, and volume finite and nonnegative')
        with self.db:
            existing = self.db.execute('SELECT volume FROM readings WHERE meter=? AND seq=?', (meter, seq)).fetchone()
            if existing is not None and existing[0] != volume:
                raise ValueError('same meter and sequence with different volume')
            self.db.execute('INSERT OR IGNORE INTO readings(meter,seq,volume) VALUES(?,?,?)', (meter, seq, volume))
        self.kick(meter)
        return {'accepted': True, 'duplicate': existing is not None}

    def status(self, meter):
        total, done = self.db.execute('SELECT count(*), coalesce(sum(done),0) FROM readings WHERE meter=?', (meter,)).fetchone()
        return {'meter_id': meter, 'received': total, 'done': done, 'pending': total-done}

    async def drain(self, meter):
        try:
            while True:
                row = self.db.execute('SELECT seq,volume FROM readings WHERE meter=? AND done=0 ORDER BY ordinal LIMIT 1', (meter,)).fetchone()
                if row is None:
                    return
                seq, volume = row
                flow_id = reading_flow_id(meter, seq)
                try:
                    await self.client.start_flow(self.flow, flow_id, Reading(meter, seq, volume), StartFlowOptions(request_id=flow_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
                    while True:
                        try:
                            result = await self.client.wait_for_flow(flow_id, timedelta(seconds=30))
                            break
                        except LongPollTimeoutError:
                            continue
                    if result.status != FlowStatus.COMPLETED:
                        print(f'Flow {flow_id} failed: {result.error_message}', file=sys.stderr, flush=True)
                        return
                    with self.db:
                        self.db.execute('UPDATE readings SET done=1 WHERE meter=? AND seq=?', (meter, seq))
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    print(f'Dispatch {flow_id}: {exc}; retrying', file=sys.stderr, flush=True)
                    await asyncio.sleep(1)
        finally:
            self.tasks.pop(meter, None)

async def main():
    db_path = os.environ.get('METER_DB', 'meter-inbox.sqlite3')
    lock = open(db_path + '.lock', 'a')
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    db = sqlite3.connect(db_path)
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('PRAGMA synchronous=FULL')
    db.execute('CREATE TABLE IF NOT EXISTS readings (ordinal INTEGER PRIMARY KEY, meter TEXT NOT NULL, seq INTEGER NOT NULL, volume REAL NOT NULL, done INTEGER NOT NULL DEFAULT 0, UNIQUE(meter,seq))')
    db.commit()
    address = os.environ.get('DEX_ADDRESS', '127.0.0.1:8801')
    flow = MeterReadingFlow()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 30))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = Controller(db, client, flow)
        for (meter,) in db.execute('SELECT DISTINCT meter FROM readings WHERE done=0'):
            controller.kick(meter)
        print('ready', file=sys.stderr, flush=True)
        while line := await asyncio.to_thread(sys.stdin.readline):
            try:
                request = json.loads(line)
                if request['action'] == 'receive':
                    response = controller.accept(request)
                elif request['action'] == 'status':
                    response = controller.status(request['meter_id'])
                elif request['action'] == 'reading_state':
                    flow_id = reading_flow_id(request['meter_id'], request['sequence'])
                    values = await client.get_attributes(flow_id, DONE, LEAK)
                    response = {'flow_id': flow_id, 'done': values.get(DONE, 0), 'leak': values.get(LEAK)}
                else:
                    raise ValueError('unknown action')
                print(json.dumps(response, allow_nan=False), flush=True)
            except (KeyError, TypeError, ValueError, FlowNotFoundError) as exc:
                print(json.dumps({'error': str(exc)}), flush=True)
    finally:
        for task in list(controller.tasks.values()) if 'controller' in locals() else []:
            task.cancel()
        if 'controller' in locals():
            await asyncio.gather(*controller.tasks.values(), return_exceptions=True)
        await worker.close()
        await worker_task
        await client.close()
        cache.close()
        db.close()
        lock.close()

if __name__ == '__main__':
    asyncio.run(main())
