package example.exammarking;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.util.List;

/** A minimal controller: open a marking session, send sheets from stations, read the counts. */
public class MarkingSessionController {
    /** What a scanning station is told about a sheet it sent. */
    public enum SheetDelivery { ACCEPTED, SEND_AGAIN_LATER, SESSION_ENDED }

    private final Client client;
    private final MarkingSessionFlow flow;

    public MarkingSessionController(final Client client, final MarkingSessionFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String markingSessionFlowId(final String sessionNumber) {
        return "marking-session-" + sessionNumber;
    }

    /** Opens one session per session number with its first batch; a repeat opens nothing new. */
    public String openSession(final String sessionNumber, final List<ExamSheet> firstBatch) {
        if (firstBatch.isEmpty() || firstBatch.size() > MarkingSessionFlow.MAX_WAITING_SHEETS) {
            throw new IllegalArgumentException(
                    "a first batch has 1 to " + MarkingSessionFlow.MAX_WAITING_SHEETS + " sheets");
        }
        final String flowId = markingSessionFlowId(sessionNumber);
        try {
            // The default ID reuse policy never starts a second run for an ended session.
            client.startFlow(flow, flowId, new MarkingSessionStart(sessionNumber, firstBatch));
        } catch (final FlowAlreadyStartedException alreadyStarted) {
            // The session already has its run.
        }
        return flowId;
    }

    /** Sends one sheet from a station and tells the station what happened to it. */
    public SheetDelivery sendSheet(final String sessionNumber, final ExamSheet sheet) {
        try {
            final boolean accepted = client.invokeRPC(stub(sessionNumber)::sendSheet, sheet).booleanValue();
            return accepted ? SheetDelivery.ACCEPTED : SheetDelivery.SEND_AGAIN_LATER;
        } catch (final FlowNotActiveOrNotFoundException | FlowNotFoundException | FlowClosingException ended) {
            return SheetDelivery.SESSION_ENDED;
        } catch (final RpcLockConflictException lockConflict) {
            // Another send held the session's lock; nothing was queued, so the station sends again.
            return SheetDelivery.SEND_AGAIN_LATER;
        }
    }

    /** Reads graded, being graded, and waiting counts; an ended session has nothing waiting. */
    public SessionCounts readCounts(final String sessionNumber) {
        try {
            return client.invokeRPC(stub(sessionNumber)::describeSession);
        } catch (final FlowNotActiveOrNotFoundException | FlowNotFoundException | FlowClosingException ended) {
            final AttributeValues values = client.getAttributes(
                    markingSessionFlowId(sessionNumber),
                    MarkingSessionFlow.sheetsGraded,
                    MarkingSessionFlow.sheetsGradingFailed,
                    MarkingSessionFlow.sheetsInGrading);
            return new SessionCounts(
                    values.get(MarkingSessionFlow.sheetsGraded).orElse(0),
                    values.get(MarkingSessionFlow.sheetsGradingFailed).orElse(0),
                    values.get(MarkingSessionFlow.sheetsInGrading).orElse(0),
                    0);
        }
    }

    private MarkingSessionFlow stub(final String sessionNumber) {
        return client.newRpcStub(MarkingSessionFlow.class, markingSessionFlowId(sessionNumber));
    }

    public static MarkingSessionController create(final String serverAddress) {
        final GradeSheetFlow gradeSheetFlow = new GradeSheetFlow(new FakeScoringService());
        final MarkingSessionFlow flow = new MarkingSessionFlow();
        final BlobCache cache =
                BlobCache.open(new BlobCacheConfig(".dex-blob-cache/marking-sessions", 256L * 1024 * 1024));
        final ClientOptions options = ClientOptions.newBuilder().serverAddress(serverAddress).build();
        final Client client = new Client(new Registry(List.of(gradeSheetFlow, flow)), cache, options);
        return new MarkingSessionController(client, flow);
    }

    /** Demo: open a session, send a burst, print what each station is told, read the counts. */
    public static void main(final String[] args) {
        final MarkingSessionController controller = create(
                System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801"));
        controller.openSession("2026-06-A", List.of(sheet("s1"), sheet("s2"), sheet("s3")));
        for (final String sheetId : List.of("s4", "s5")) {
            System.out.println(sheetId + " " + controller.sendSheet("2026-06-A", sheet(sheetId)));
        }
        final SessionCounts counts = controller.readCounts("2026-06-A");
        System.out.println("graded=" + counts.graded + " inGrading=" + counts.inGrading
                + " waiting=" + counts.waiting);
    }

    private static ExamSheet sheet(final String sheetId) {
        return new ExamSheet(sheetId, "cand-" + sheetId, "station-1");
    }
}
