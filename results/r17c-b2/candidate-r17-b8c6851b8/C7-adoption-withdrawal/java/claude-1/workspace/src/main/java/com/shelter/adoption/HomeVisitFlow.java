package com.shelter.adoption;

import com.shelter.adoption.Dtos.HomeVisitRequest;
import com.shelter.adoption.Dtos.VisitPoll;
import com.shelter.adoption.Dtos.VisitStop;
import com.shelter.adoption.Dtos.VisitStopResult;
import io.superdurable.dex.*;
import java.io.IOException;
import java.time.Duration;
import java.time.Instant;

/**
 * One home visit, tracked by its visit number (the Flow ID). Looked up, retried, stopped by that number, and
 * started by the adoption application or directly by partner shelters.
 */
public class HomeVisitFlow implements Flow<HomeVisitRequest> {
    /** A visit nobody stops ends on its own after this long. */
    public static final Duration MAX_VISIT_DURATION = Duration.ofDays(21);

    public static final String BOOKING = "BOOKING";
    public static final String SCHEDULED = "SCHEDULED";
    public static final String PASS = "PASS";
    public static final String FAIL = "FAIL";
    public static final String CANCELLED = "CANCELLED";
    public static final String TIMED_OUT = "TIMED_OUT";

    public final Attribute<String> visitStatus = Attribute.define("visit-status", String.class);
    public final Attribute<String> applicationNumber = Attribute.define("visit-application-number", String.class);

    private final VisitServiceClient visits;
    private final BookVisit bookVisit = new BookVisit();
    private final PollVisit pollVisit = new PollVisit();
    private final CancelVisit cancelVisit = new CancelVisit();

    public HomeVisitFlow(VisitServiceClient visits) {
        this.visits = visits;
    }

    /** Start options every starter should use: the 21 day limit, and the application identity if any. */
    public StartFlowOptions startOptions(HomeVisitRequest request, String requestId) {
        StartFlowOptions.Builder b = StartFlowOptions.newBuilder()
                .timeout(MAX_VISIT_DURATION.plusHours(1))
                .timeoutPolicy(FlowTimeoutPolicy.HANDLER)
                .idReusePolicy(IdReusePolicy.ALLOW_IF_NOT_RUNNING)
                .ignoreAlreadyStarted(true)
                .requestId(requestId);
        if (request.applicationNumber() != null) {
            b.addAttribute(applicationNumber, request.applicationNumber());
        }
        return b.build();
    }

    @Override
    public StepList<HomeVisitRequest> getSteps() {
        return StepList.startStep(bookVisit).otherSteps(pollVisit, cancelVisit);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(visitStatus, applicationNumber);
    }

    static int pollSeconds(int round, int capSeconds) {
        return Math.min(capSeconds, 2 << Math.min(round, 5));
    }

    /** Ends a stopped visit: cancel at the service (a finished visit keeps its result). */
    private String cancelAtService(String visitNumber, String ifCancelled) throws IOException, InterruptedException {
        String status = visits.cancel(visitNumber);
        return switch (status) {
            case "pass" -> PASS;
            case "fail" -> FAIL;
            default -> ifCancelled;
        };
    }

    // dex:group group-id:booking group-label:"Booking"
    // dex:explanation text:"Book the home visit at the visit service under a reference unique to this run."
    final class BookVisit implements Step<HomeVisitRequest> {
        @Override
        public Class<HomeVisitRequest> getInputType() {
            return HomeVisitRequest.class;
        }

        @Override
        public StepDecision execute(Context context, HomeVisitRequest request) {
            try {
                // Same across retries and overlapping attempts of this run; a later run books afresh.
                String reference = "visit:" + context.getFlowId() + ":" + context.getRunId();
                visits.book(reference, context.getFlowId(), request.applicationNumber(), request.applicant(),
                        request.animal());
            } catch (IOException e) {
                throw new IllegalStateException(e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
            visitStatus.set(context, SCHEDULED);
            return StepDecision.goTo(PollVisit.class, new VisitPoll(request, 0));
        }
    }

    // dex:group group-id:visiting group-label:"Visit"
    // dex:explanation text:"Check the visit result at growing intervals until it is done or 21 days have passed."
    final class PollVisit implements Step<VisitPoll> {
        @Override
        public Class<VisitPoll> getInputType() {
            return VisitPoll.class;
        }

        @Override
        public Wait waitFor(Context context, VisitPoll poll) {
            return Wait.until(Timer.byDuration(Duration.ofSeconds(pollSeconds(poll.round(), 60))));
        }

        @Override
        public StepDecision execute(Context context, VisitPoll poll) {
            try {
                String status = visits.status(context.getFlowId());
                switch (status) {
                    case "pass":
                        visitStatus.set(context, PASS);
                        return StepDecision.forceComplete(PASS);
                    case "fail":
                        visitStatus.set(context, FAIL);
                        return StepDecision.forceComplete(FAIL);
                    case "cancelled":
                        visitStatus.set(context, CANCELLED);
                        return StepDecision.forceComplete(CANCELLED);
                    default:
                        break;
                }
            } catch (IOException e) {
                throw new IllegalStateException(e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
            if (Instant.now().isAfter(context.getFlowStartedAt().plus(MAX_VISIT_DURATION))) {
                return StepDecision.goTo(CancelVisit.class, new VisitStop(TIMED_OUT));
            }
            return StepDecision.goTo(PollVisit.class, new VisitPoll(poll.request(), poll.round() + 1));
        }
    }

    // dex:group group-id:stopping group-label:"Stopping"
    // dex:explanation text:"Cancel the visit at the visit service so no visitor is sent, then close the job."
    final class CancelVisit implements Step<VisitStop> {
        @Override
        public Class<VisitStop> getInputType() {
            return VisitStop.class;
        }

        @Override
        public StepDecision execute(Context context, VisitStop stop) {
            try {
                String end = cancelAtService(context.getFlowId(), TIMED_OUT.equals(stop.reason()) ? TIMED_OUT : CANCELLED);
                visitStatus.set(context, end);
                return StepDecision.forceComplete(end);
            } catch (IOException e) {
                throw new IllegalStateException(e);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return StepDecision.deadEnd();
            }
        }
    }

    /** Stops this visit by its visit number: no visitor is sent. Safe to call again. */
    @RPC
    public RPCResult<VisitStopResult> stopVisit(Context context, VisitStop stop) {
        return RPCResult.of(new VisitStopResult("STOPPING"), StepMovement.of(CancelVisit.class, stop))
                .withCancelingSteps(BookVisit.class, PollVisit.class);
    }

    @RPC
    public RPCResult<String> getVisitStatus(Context context) {
        String status = visitStatus.get(context);
        return RPCResult.of(status == null ? BOOKING : status);
    }

    @Override
    public StepDecision handleTimeout(Context context) {
        try {
            String end = cancelAtService(context.getFlowId(), TIMED_OUT);
            visitStatus.set(context, end);
            return StepDecision.forceComplete(end);
        } catch (IOException e) {
            throw new IllegalStateException(e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return StepDecision.deadEnd();
        }
    }
}
