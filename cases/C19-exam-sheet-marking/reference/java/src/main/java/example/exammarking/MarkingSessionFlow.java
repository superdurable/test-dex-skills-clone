package example.exammarking;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.SubFlow;
import io.superdurable.dex.Wait;

/** Grades a session's sheets 10 at a time and ends when nothing is left. */
public class MarkingSessionFlow implements Flow<MarkingSessionStart> {
    // The scoring license allows this many gradings of one session at the same time.
    public static final int GRADING_LICENSE_LIMIT = 10;
    public static final int MAX_WAITING_SHEETS = 2_000;

    // Only TakeNextSheet consumes this Channel.
    public static final Channel<ExamSheet> waitingSheets = Channel.define("waitingSheets", ExamSheet.class);
    // Changed only under its own lock, by TakeNextSheet (+1) and GradeSheet (-1).
    public static final Attribute<Integer> sheetsInGrading = Attribute.define("sheetsInGrading", Integer.class);
    public static final Attribute<Integer> sheetsGraded = Attribute.define("sheetsGraded", Integer.class);
    public static final Attribute<Integer> sheetsGradingFailed =
            Attribute.define("sheetsGradingFailed", Integer.class);
    // Locked by the first Step and every send, so the waiting check and the publish never interleave.
    public static final Attribute<Integer> sheetsAccepted = Attribute.define("sheetsAccepted", Integer.class);

    private final OpenMarkingSession openMarkingSession = new OpenMarkingSession();
    private final StartGradingWorkers startGradingWorkers = new StartGradingWorkers();
    private final TakeNextSheet takeNextSheet = new TakeNextSheet();
    private final GradeSheet gradeSheet = new GradeSheet();

    @Override
    public StepList<MarkingSessionStart> getSteps() {
        return StepList.startStep(openMarkingSession).otherSteps(startGradingWorkers, takeNextSheet, gradeSheet);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(
                waitingSheets, sheetsInGrading, sheetsGraded, sheetsGradingFailed, sheetsAccepted);
    }

    /**
     * Accepts a sheet from a scanning station; returns false when the session is full.
     * The lock serializes concurrent sends, so the waiting list never passes 2,000.
     */
    @RPC(lockAttributes = {"sheetsAccepted"})
    public RPCResult<Boolean> sendSheet(final Context context, final ExamSheet sheet) {
        if (waitingSheets.size(context) >= MAX_WAITING_SHEETS) {
            return RPCResult.of(false);
        }
        waitingSheets.publish(context, sheet);
        sheetsAccepted.set(context, count(context, sheetsAccepted) + 1);
        return RPCResult.of(true);
    }

    /** Returns how many sheets are graded, being graded, and waiting. */
    @RPC
    public RPCResult<SessionCounts> describeSession(final Context context) {
        return RPCResult.of(new SessionCounts(
                count(context, sheetsGraded),
                count(context, sheetsGradingFailed),
                count(context, sheetsInGrading),
                waitingSheets.size(context)));
    }

    static int count(final Context context, final Attribute<Integer> counter) {
        final Integer value = counter.get(context);
        return value == null ? 0 : value;
    }

    static StepOptions counterLocks() {
        return StepOptions.newBuilder()
                .addExecuteLock(AttributeLock.of(sheetsInGrading))
                .addExecuteLock(AttributeLock.of(sheetsGraded))
                .addExecuteLock(AttributeLock.of(sheetsGradingFailed))
                .build();
    }

    // dex:group group-id:open group-label:"Open session"
    // dex:explanation text:"Queue the first batch and start the 10 grading workers."
    static final class OpenMarkingSession implements Step<MarkingSessionStart> {
        @Override
        public Class<MarkingSessionStart> getInputType() {
            return MarkingSessionStart.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().addExecuteLock(AttributeLock.of(sheetsAccepted)).build();
        }

        @Override
        public StepDecision execute(final Context context, final MarkingSessionStart start) {
            sheetsInGrading.set(context, 0);
            sheetsGraded.set(context, 0);
            sheetsGradingFailed.set(context, 0);
            final int batchSize = start.firstBatch == null ? 0 : start.firstBatch.size();
            for (int index = 0; index < batchSize; index++) {
                waitingSheets.publish(context, start.firstBatch.get(index));
            }
            sheetsAccepted.set(context, count(context, sheetsAccepted) + batchSize);
            if (batchSize == 0) {
                // The controller never starts an empty session; a sheet sent before this Step still keeps it open.
                return StepDecision.forceCompleteIfChannelsEmpty(
                        null, StepMovement.of(StartGradingWorkers.class, null), waitingSheets);
            }
            return StepDecision.goTo(StartGradingWorkers.class, null);
        }
    }

    // dex:group group-id:open group-label:"Open session"
    // dex:explanation text:"Start the 10 grading workers."
    static final class StartGradingWorkers implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepDecision execute(final Context context, final Void input) {
            final StepMovement<?>[] workers = new StepMovement<?>[GRADING_LICENSE_LIMIT];
            for (int index = 0; index < GRADING_LICENSE_LIMIT; index++) {
                workers[index] = StepMovement.of(TakeNextSheet.class, null);
            }
            return StepDecision.goToMany(workers);
        }
    }

    // dex:group group-id:workers group-label:"Grading workers"
    // dex:explanation text:"Take the next waiting sheet and count it as being graded."
    static final class TakeNextSheet implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return counterLocks();
        }

        @Override
        public Wait waitFor(final Context context, final Void input) {
            return Wait.until(waitingSheets.forOne());
        }

        @Override
        public StepDecision execute(final Context context, final Void input) {
            final ExamSheet sheet = waitingSheets.getConditionResults(context).get(0);
            sheetsInGrading.set(context, count(context, sheetsInGrading) + 1);
            return StepDecision.goTo(GradeSheet.class, sheet);
        }
    }

    // dex:group group-id:workers group-label:"Grading workers"
    // dex:explanation text:"Run the sheet's grading job, count the result, and end the session when idle."
    static final class GradeSheet implements Step<ExamSheet> {
        @Override
        public Class<ExamSheet> getInputType() {
            return ExamSheet.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return counterLocks();
        }

        @Override
        public Wait waitFor(final Context context, final ExamSheet sheet) {
            return Wait.until(SubFlow.run(GradeSheetFlow.class, sheet));
        }

        @Override
        public StepDecision execute(final Context context, final ExamSheet sheet) {
            if (SubFlow.getConditionResults(context).getStatus() == FlowStatus.COMPLETED) {
                sheetsGraded.set(context, count(context, sheetsGraded) + 1);
            } else {
                // Markers regrade a failed sheet by its grading number, the child Flow ID.
                sheetsGradingFailed.set(context, count(context, sheetsGradingFailed) + 1);
            }
            final int inGrading = count(context, sheetsInGrading) - 1;
            sheetsInGrading.set(context, inGrading);
            if (inGrading == 0) {
                // Atomic: a sheet accepted at this moment keeps the session open and is graded.
                return StepDecision.forceCompleteIfChannelsEmpty(
                        null, StepMovement.of(TakeNextSheet.class, null), waitingSheets);
            }
            return StepDecision.goTo(TakeNextSheet.class, null);
        }
    }
}
