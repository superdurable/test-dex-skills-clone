"""Minimal trusted-server controller; authenticate employees before calling it."""
import asyncio
from datetime import timedelta
import hashlib

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from dex_agents import AgentSessionClient
from travel import make_flow


class TravelController:
    def __init__(self, address: str = '127.0.0.1:8801', cache_dir: str = '.dex-cache'):
        self.flow = make_flow()
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 26))
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address))
        self.sessions = AgentSessionClient(self.client, self.flow)
        self.worker_task = None

    async def __aenter__(self):
        self.worker_task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)
        return self

    async def __aexit__(self, *exc):
        await self.worker.close()
        await self.worker_task
        await self.client.close()
        self.cache.close()

    @staticmethod
    def session_id(employee_id: str) -> str:
        if not employee_id.strip():
            raise ValueError('employee ID is required')
        return 'travel-' + hashlib.sha256(employee_id.encode()).hexdigest()

    async def start(self, employee_id: str) -> str:
        sid = self.session_id(employee_id)
        options = StartFlowOptions(request_id=sid, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW)
        await self.sessions.start_session(sid, options=options, session_settings={'model': 'fast'})
        return sid

    async def send(self, employee_id: str, text: str) -> bool:
        return await self.sessions.send_user_message(self.session_id(employee_id), text)

    async def stop(self, employee_id: str, turn_id: str) -> bool:
        if not turn_id:
            raise ValueError('the active turn ID is required')
        return await self.sessions.cancel_turn(self.session_id(employee_id), turn_id)

    async def decide(self, employee_id: str, interrupt_id: str, approve: bool) -> bool:
        return await self.sessions.resolve_interrupt(self.session_id(employee_id), interrupt_id, approved=approve)

    async def set_model(self, employee_id: str, model: str) -> bool:
        if model not in ('fast', 'careful'):
            raise ValueError('model must be fast or careful')
        return await self.sessions.update_session_settings(self.session_id(employee_id), {'model': model})

    async def snapshot(self, employee_id: str):
        return await self.sessions.get_agent_snapshot(self.session_id(employee_id))

    async def history(self, employee_id: str, before_sequence: int | None = None, limit: int = 50):
        return await self.sessions.list_agent_messages(self.session_id(employee_id), before_sequence=before_sequence, limit=limit)

    async def event(self, employee_id: str, resume_token: str = '', timeout_seconds: int = 30):
        return await self.sessions.read_agent_event(self.session_id(employee_id), resume_token, timedelta(seconds=timeout_seconds))
