import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GymController } from "./controller.js";

const gym = await GymController.start(process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801", await mkdtemp(join(tmpdir(), "gym-")), () => "2026-01-01T00:00:00Z");
const id = `conc-${process.pid}`;
await gym.joinChain(id, "Race");
console.log("status", await gym.gymStatus(id));
const reg = await Promise.all(Array.from({ length: 60 }, (_, i) => gym.registerMember(id, { cardNumber: `m-${i}`, name: `n${i}`, tier: "t", waiverSignedOn: null, beltCertified: false })));
console.log("registered ok:", reg.filter((r) => "status" in r && r.status === "ok").length);
const ups = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => gym.updateMember(id, { cardNumber: "M-0", ...(i % 2 ? { name: `x${i}` } : { beltCertified: true }) })));
console.log("updates", ups.map((u) => u.status).join(","));
console.log(await gym.getMember(id, "m-0"));
await gym.leaveChain(id, "done");
console.log(await gym.getMember(id, "m-0"), await gym.listCheckIns(id));
await gym.stop();
await rm(tmpdir() + "/nothing", { force: true });
