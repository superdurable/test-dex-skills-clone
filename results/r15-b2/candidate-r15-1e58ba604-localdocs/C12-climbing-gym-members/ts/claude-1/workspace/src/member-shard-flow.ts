import { StepList, type Context, type Flow, type PersistenceSchema, type RPCResult, declareRPCMethod } from "@superdurable/dex";
import { members, memberResultCodec, memberCodec, updateInputCodec, type Member, type MemberPatch } from "./model.js";

type MemberResult = { readonly status: "ok" | "exists" | "not-found"; readonly member?: Member };

/**
 * One hash shard of a gym's member directory. Each member is one AttributeMap instance, so a
 * lookup or update loads and locks only that member. Callers pass the instance lock and load per
 * call (see controller). Shards keep each run's state far below the Flow state budget.
 */
export class MemberShardFlow implements Flow<void> {
  public getFlowType(): string { return "MemberShardFlow"; }
  public getSteps(): StepList<void> { return StepList.empty<void>(); }
  public getPersistenceSchema(): PersistenceSchema { return { attributes: [members] }; }

  /** Caller locks and loads members[card]. */
  public registerMember(context: Context, member: Member): RPCResult<MemberResult> {
    if (members.get(context, member.cardNumber) !== undefined) return { output: { status: "exists" } };
    members.set(context, member.cardNumber, member);
    return { output: { status: "ok", member } };
  }

  /** Caller locks and loads members[card]. Applies only the fields present in the patch. */
  public updateMember(context: Context, input: { readonly cardNumber: string; readonly patch: MemberPatch }): RPCResult<MemberResult> {
    const current = members.get(context, input.cardNumber);
    if (current === undefined) return { output: { status: "not-found" } };
    const p = input.patch;
    const next: Member = {
      cardNumber: current.cardNumber,
      name: p.name ?? current.name,
      tier: p.tier ?? current.tier,
      waiverSignedOn: p.waiverSignedOn === undefined ? current.waiverSignedOn : p.waiverSignedOn,
      beltCertified: p.beltCertified ?? current.beltCertified,
    };
    members.set(context, input.cardNumber, next);
    return { output: { status: "ok", member: next } };
  }
}
declareRPCMethod(MemberShardFlow, "registerMember", { inputCodec: memberCodec, outputCodec: memberResultCodec });
declareRPCMethod(MemberShardFlow, "updateMember", { inputCodec: updateInputCodec, outputCodec: memberResultCodec });
