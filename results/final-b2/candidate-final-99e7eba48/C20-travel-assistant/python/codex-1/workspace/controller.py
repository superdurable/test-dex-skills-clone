"""Programmatic controller; its caller must authenticate the employee."""
import asyncio
import hashlib
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 IdReusePolicy, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from dex_agents import AgentSessionClient
from travel import build_flow


class TravelController:
    def __init__(self, address='127.0.0.1:8801', cache_dir='.dex-cache'):
        self.flow = build_flow()
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 128 * 1024 * 1024))
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(server_address=address))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address))
        self.sessions = AgentSessionClient(self.client, self.flow)
        self.worker_task = None

    async def open(self):
        self.worker_task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)
        return self

    async def close(self):
        await self.worker.close()
        if self.worker_task:
            await self.worker_task
        await self.client.close()
        self.cache.close()

    @staticmethod
    def session_id(employee_id: str) -> str:
        if not employee_id:
            raise ValueError('employee ID is required')
        return 'travel-' + hashlib.sha256(employee_id.encode()).hexdigest()

    async def start(self, employee_id: str):
        sid = self.session_id(employee_id)
        await self.sessions.start_session(sid, options=StartFlowOptions(
            request_id='start-' + sid, id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True), session_settings={'model': 'fast'})
        return sid

    async def send(self, employee_id: str, text: str):
        return await self.sessions.send_user_message(self.session_id(employee_id), text)

    async def stop(self, employee_id: str, turn_id: str):
        return await self.sessions.cancel_turn(self.session_id(employee_id), turn_id)

    async def approve(self, employee_id: str, interrupt_id: str, approved: bool):
        return await self.sessions.resolve_interrupt(self.session_id(employee_id), interrupt_id, approved=approved)

    async def set_model(self, employee_id: str, model: str):
        if model not in ('fast', 'careful'):
            raise ValueError('model must be fast or careful')
        return await self.sessions.update_session_settings(self.session_id(employee_id), {'model': model})

    async def snapshot(self, employee_id: str):
        return await self.sessions.get_agent_snapshot(self.session_id(employee_id))

    async def history(self, employee_id: str, before_sequence=None, limit=50):
        return await self.sessions.list_agent_messages(self.session_id(employee_id), before_sequence=before_sequence, limit=limit)

    async def next_event(self, employee_id: str, resume_token='', timeout=timedelta(seconds=15)):
        return await self.sessions.read_agent_event(self.session_id(employee_id), resume_token, timeout)
