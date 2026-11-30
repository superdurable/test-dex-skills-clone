package board;
import io.superdurable.dex.*;

/** Independently addressable grading job. */
public class GradingFlow implements Flow<SessionFlow.Job> {
    public final Attribute<Integer> score=Attribute.define("score",Integer.class);
    private final ScoreSheet scoreSheet=new ScoreSheet();
    private final ReportScore reportScore=new ReportScore();
    private final java.util.function.Supplier<Client> client;
    public GradingFlow(java.util.function.Supplier<Client> client){this.client=client;}
    public StepList<SessionFlow.Job> getSteps(){return StepList.startStep(scoreSheet).otherSteps(reportScore);}
    public PersistenceSchema getPersistenceSchema(){return PersistenceSchema.of(score);}
    // dex:group group-id:scoring group-label:"Scoring"
    // dex:explanation text:"Call the scoring service; this example returns a fixed score."
    final class ScoreSheet implements Step<SessionFlow.Job> {
        public Class<SessionFlow.Job> getInputType(){return SessionFlow.Job.class;}
        public StepDecision execute(Context ctx,SessionFlow.Job job){score.set(ctx,scoringService(job.gradingNumber())); return StepDecision.goTo(ReportScore.class,job);}
    }
    static int scoringService(String gradingNumber){return 80;}
    // dex:group group-id:scoring group-label:"Scoring"
    // dex:explanation text:"Notify the owning session that this grading job finished."
    final class ReportScore implements Step<SessionFlow.Job> {
        public Class<SessionFlow.Job> getInputType(){return SessionFlow.Job.class;}
        public StepDecision execute(Context ctx,SessionFlow.Job job){
            if(job.sessionId()!=null) { SessionFlow stub=client.get().newRpcStub(SessionFlow.class,job.sessionId()); client.get().invokeRPC(stub::reportGrading,job.gradingNumber()); }
            return StepDecision.gracefulComplete(80);
        }
    }
}
