package board;

import io.superdurable.dex.*;
import java.util.List;

/** One run per session number. Sheet IDs are globally unique grading numbers. */
public class SessionFlow implements Flow<SessionFlow.Batch> {
    public record Batch(String[] gradingNumbers) {}
    public record Counts(int graded, int grading, int waiting) {}
    public record Job(String sessionId, String gradingNumber) {}
    public final Attribute<Counts> counts = Attribute.define("counts", Counts.class);
    public final Channel<String> sheets = Channel.define("sheets", String.class);
    public final ChannelMap<String> finished = ChannelMap.define("finished", String.class);
    private final ReceiveBatch receive = new ReceiveBatch();
    private final TakeSheet take = new TakeSheet();
    private final LaunchGrading launch = new LaunchGrading();
    private final AwaitGrading await = new AwaitGrading();
    private final java.util.function.Supplier<Client> client;
    private final GradingFlow grading;
    public SessionFlow(java.util.function.Supplier<Client> client, GradingFlow grading) { this.client=client; this.grading=grading; }
    @Override public StepList<Batch> getSteps() { return StepList.startStep(receive).otherSteps(take, launch, await); }
    @Override public PersistenceSchema getPersistenceSchema() { return PersistenceSchema.of(counts, sheets, finished); }
    @RPC(lockAttributes={"counts"})
    public RPCResult<String> submitSheet(Context ctx, String number) {
        if (number == null || number.isBlank() || number.contains("/")) return RPCResult.of("INVALID");
        Counts c=counts.get(ctx);
        if(c==null) return RPCResult.of("RETRY");
        if(c.waiting()>=2000) return RPCResult.of("FULL");
        counts.set(ctx,new Counts(c.graded(),c.grading(),c.waiting()+1));
        sheets.publish(ctx,number);
        return RPCResult.of("ACCEPTED");
    }
    @RPC public void reportGrading(Context ctx, String number) { finished.publish(ctx,number,number); }
    // dex:group group-id:admission group-label:"Admission"
    // dex:explanation text:"Record the first scan batch and open ten grading slots."
    final class ReceiveBatch implements Step<Batch> {
        public Class<Batch> getInputType(){return Batch.class;}
        public StepOptions getStepOptions(){return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(counts)).build();}
        public StepDecision execute(Context ctx, Batch batch){
            if(batch==null || batch.gradingNumbers()==null || batch.gradingNumbers().length==0 || batch.gradingNumbers().length>2000) return StepDecision.forceFail("first batch must contain 1 to 2000 sheets");
            for(String n:batch.gradingNumbers()) { if(n==null || n.isBlank() || n.contains("/")) return StepDecision.forceFail("invalid grading number"); sheets.publish(ctx,n); }
            counts.set(ctx,new Counts(0,0,batch.gradingNumbers().length));
            StepMovement<?>[] slots=new StepMovement<?>[10];
            for(int i=0;i<10;i++) slots[i]=StepMovement.of(TakeSheet.class,null);
            return StepDecision.goToMany(slots);
        }
    }
    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Reserve one sheet and one of the ten slots."
    final class TakeSheet implements Step<Void> {
        public Class<Void> getInputType(){return Void.class;}
        public Wait waitFor(Context ctx,Void ignored){return Wait.until(sheets.forOne());}
        public StepOptions getStepOptions(){return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(counts)).build();}
        public StepDecision execute(Context ctx,Void ignored){
            List<String> items=sheets.getConditionResults(ctx); Counts c=counts.get(ctx);
            counts.set(ctx,new Counts(c.graded(),c.grading()+1,c.waiting()-1));
            return StepDecision.goTo(LaunchGrading.class,new Job(ctx.getFlowId(),items.get(0)));
        }
    }
    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Start the independently identifiable grading job with a stable request ID."
    final class LaunchGrading implements Step<Job> {
        public Class<Job> getInputType(){return Job.class;}
        public StepDecision execute(Context ctx,Job job){
            client.get().startFlow(grading,"grading-"+job.gradingNumber(),job,StartFlowOptions.newBuilder().requestId("initial-"+job.sessionId()+"-"+job.gradingNumber()).ignoreAlreadyStarted(true).idReusePolicy(IdReusePolicy.DISALLOW).build());
            return StepDecision.goTo(AwaitGrading.class,job);
        }
    }
    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Release a slot and close atomically only when no accepted sheet remains."
    final class AwaitGrading implements Step<Job> {
        public Class<Job> getInputType(){return Job.class;}
        public Wait waitFor(Context ctx,Job job){return Wait.until(finished.forOne(job.gradingNumber()));}
        public StepOptions getStepOptions(){return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(counts)).build();}
        public StepDecision execute(Context ctx,Job job){
            Counts c=counts.get(ctx); Counts next=new Counts(c.graded()+1,c.grading()-1,c.waiting()); counts.set(ctx,next);
            if(next.grading()==0 && next.waiting()==0) return StepDecision.forceCompleteIfChannelsEmpty(next,StepMovement.of(TakeSheet.class,null),sheets);
            return StepDecision.goTo(TakeSheet.class,null);
        }
    }
}
