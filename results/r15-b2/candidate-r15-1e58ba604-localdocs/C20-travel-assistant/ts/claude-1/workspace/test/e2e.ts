// Drives the running controller over HTTP. Env: CONTROLLER (default http://localhost:3000), DEX_TEST_SERVICES_URL.
import assert from "node:assert/strict";
const C = process.env.CONTROLLER ?? "http://localhost:3000";
const S = process.env.DEX_TEST_SERVICES_URL!;
const run = Date.now().toString(36);
const call = async (m: string, p: string, b?: unknown): Promise<any> => {
  const r = await fetch(C + p, { method: m, body: b ? JSON.stringify(b) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(`${p}: ${JSON.stringify(j)}`);
  return j;
};
const until = async <T>(what: string, f: () => Promise<T | undefined | false>, ms = 20000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v as T;
    if (Date.now() > end) throw new Error("timeout: " + what);
    await new Promise((r) => setTimeout(r, 150));
  }
};
const hist = async (e: string) => (await call("GET", `/employees/${e}/history?limit=200`)).messages as any[];
const idle = (e: string) => until("idle", async () => (await call("GET", `/employees/${e}/state`)).status === "idle");

async function main() {
  // 1. booking with a timeout after apply; one approval; queued messages meanwhile
  const a = `a${run}`;
  await call("POST", `/employees/${a}/start`);
  await fetch(`${S}/_control/faults`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ service: "booking", endpoint: "book_flight", mode: "timeout_after_apply", count: 1 }) });
  await call("POST", `/employees/${a}/messages`, { text: "please book DX100" });
  const st = await until("approval", async () => (await call("GET", `/employees/${a}/state`)).pendingApproval);
  assert.equal(st.tool, "book_flight");
  await call("POST", `/employees/${a}/messages`, { text: "second question" });
  await call("POST", `/employees/${a}/messages`, { text: "third question" });
  const s2 = await call("GET", `/employees/${a}/state`);
  assert.deepEqual(s2.queued.map((q: any) => q.text), ["second question", "third question"]);
  const d1 = await call("POST", `/employees/${a}/approvals`, { requestId: st.requestId, approve: true });
  const d2 = await call("POST", `/employees/${a}/approvals`, { requestId: st.requestId, approve: true });
  assert.equal(d1.accepted, true);
  console.log("second approve:", JSON.stringify(d2));
  await until("3 turns done", async () => (await hist(a)).filter((m) => m.role === "user").length === 3 && (await call("GET", `/employees/${a}/state`)).status === "idle");
  const h = await hist(a);
  console.log(h.map((m) => `${m.seq} ${m.role}: ${(m.content ?? JSON.stringify(m.toolCall)).slice(0, 90)}`).join("\n"));
  const tool = h.filter((m) => m.role === "tool");
  assert.equal(tool.length, 1);
  assert.match(tool[0].content, /BK-/);
  assert.deepEqual(h.filter((m) => m.role === "user").map((m) => m.content), ["please book DX100", "second question", "third question"]);

  // 2. stop while approval is pending, then continue
  const b = `b${run}`;
  await call("POST", `/employees/${b}/start`);
  await call("POST", `/employees/${b}/messages`, { text: "cancel booking BK-000001" });
  const p = await until("approval", async () => (await call("GET", `/employees/${b}/state`)).pendingApproval);
  await call("POST", `/employees/${b}/messages`, { text: "hello again" });
  console.log("stop:", JSON.stringify(await call("POST", `/employees/${b}/stop`)));
  await until("hello answered", async () => (await hist(b)).some((m) => m.role === "assistant" && m.content?.startsWith("I can")));
  const hb = await hist(b);
  assert.ok(hb.some((m) => m.kind === "stopped"));
  const late = await call("POST", `/employees/${b}/approvals`, { requestId: p.requestId, approve: true });
  assert.equal(late.accepted, false);
  console.log("stop idle:", JSON.stringify(await call("POST", `/employees/${b}/stop`)));

  // 3. decline, model switch
  const c = `c${run}`;
  await call("POST", `/employees/${c}/start`);
  await call("POST", `/employees/${c}/model`, { model: "careful" });
  await call("POST", `/employees/${c}/messages`, { text: "search flights SFO to JFK" });
  await until("idle", async () => (await hist(c)).length >= 4);
  await idle(c);
  await call("POST", `/employees/${c}/messages`, { text: "book DX200" });
  const q = await until("approval", async () => (await call("GET", `/employees/${c}/state`)).pendingApproval);
  await call("POST", `/employees/${c}/approvals`, { requestId: q.requestId, approve: false });
  await until("declined", async () => (await hist(c)).some((m) => m.role === "tool" && /declined/.test(m.content)));
  await idle(c);
  console.log("state c:", JSON.stringify(await call("GET", `/employees/${c}/state`)));

  // 4. compaction + paging
  const d = `d${run}`;
  await call("POST", `/employees/${d}/start`);
  for (let i = 0; i < 24; i++) await call("POST", `/employees/${d}/messages`, { text: `chat ${i}` });
  await until("all answered", async () => (await hist(d)).length >= 48, 60000);
  await idle(d);
  const sd = await call("GET", `/employees/${d}/state`);
  console.log("summary:", sd.summary);
  assert.ok(sd.summary.startsWith("Summary"));
  const pg = await call("GET", `/employees/${d}/history?limit=20`);
  const pg2 = await call("GET", `/employees/${d}/history?limit=20&before=${pg.nextBefore}`);
  assert.equal(pg.messages.length, 20);
  assert.equal(pg2.messages[19].seq + 1, pg.messages[0].seq);
  console.log("OK");
}
main().catch((e) => { console.error(e); process.exit(1); });
