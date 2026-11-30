package com.examboard.marking;

import com.examboard.marking.MarkingSessionFlow.SheetFinished;
import com.examboard.marking.MarkingSessionFlow.SheetMessage;
import com.examboard.marking.SheetGradingFlow.GradingRequest;
import com.examboard.marking.SheetGradingFlow.ScoreResult;
import com.examboard.marking.SheetGradingFlow.ScoringService;
import io.superdurable.dex.Client;
import io.superdurable.dex.Flow;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

/** Wires both Flows, the Dex runtime and the controller. */
public final class MarkingApp implements AutoCloseable {

    /** Stand-in for the external scoring service: always the same result. */
    public static final ScoringService FIXED_SCORING = request -> new ScoreResult(42, 50);

    private final DexRuntime runtime;
    private final MarkingController controller;

    private MarkingApp(DexRuntime runtime, MarkingController controller) {
        this.runtime = runtime;
        this.controller = controller;
    }

    public static MarkingApp start(String serverAddress, String cacheDirectory) throws Exception {
        return start(serverAddress, cacheDirectory, FIXED_SCORING);
    }

    public static MarkingApp start(String serverAddress, String cacheDirectory, ScoringService scoring)
            throws Exception {
        // The Client exists only after the Registry (and so the Flows) is built.
        AtomicReference<Client> clientRef = new AtomicReference<>();
        SheetGradingFlow gradingFlow = new SheetGradingFlow(scoring, report -> notifySession(clientRef.get(), report));
        MarkingSessionFlow sessionFlow = new MarkingSessionFlow(
                (sessionNumber, sheet) -> startGrading(clientRef.get(), gradingFlow, sessionNumber, sheet));
        DexRuntime runtime = DexRuntime.start(serverAddress, cacheDirectory, List.<Flow<?>>of(sessionFlow, gradingFlow));
        clientRef.set(runtime.client());
        return new MarkingApp(runtime, new MarkingController(runtime.client(), sessionFlow, gradingFlow));
    }

    public MarkingController controller() {
        return controller;
    }

    @Override
    public void close() throws InterruptedException {
        runtime.close();
    }

    /** Idempotent: same Flow ID and Request ID on every retry of the same sheet. */
    private static void startGrading(Client client, SheetGradingFlow gradingFlow, String sessionNumber,
                                     SheetMessage message) {
        GradingRequest request = new GradingRequest(sessionNumber, message.gradingNumber(),
                message.sheet().sheetId(), message.sheet().stationId(), message.sheet().scanUri());
        client.startFlow(gradingFlow, message.gradingNumber(), request, StartFlowOptions.newBuilder()
                .requestId("start-" + message.gradingNumber())
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .ignoreAlreadyStarted(true)
                .addAttribute(gradingFlow.gradingStatus, SheetGradingFlow.STATUS_SCORING)
                .build());
    }

    private static void notifySession(Client client, SheetFinished report) {
        MarkingSessionFlow stub = client.newRpcStub(MarkingSessionFlow.class,
                MarkingSessionFlow.flowId(report.sessionNumber()));
        try {
            client.invokeRPC(stub::recordSheetFinished, report);
        } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException sessionGone) {
            // The session was stopped by an operator. Nothing is left to tell.
        }
    }
}
