package board;

import io.superdurable.dex.*;
import java.util.Optional;

/** Java client boundary for the independent grading job. */
public final class GradingController {
    private final Client client;
    private final GradingFlow grading;

    public GradingController(Client client, GradingFlow grading) {
        this.client = client;
        this.grading = grading;
    }

    /** requestId must identify the entire request and remain stable across retries. */
    public String start(GradingFlow.Request request, String requestId) {
        if (request == null || request.gradingNumber() == null || request.gradingNumber().isBlank()
                || request.sheetNumber() == null || request.sheetNumber().isBlank()
                || requestId == null || requestId.isBlank()) throw new IllegalArgumentException("identifiers are required");
        return client.startFlow(grading, flowId(request.gradingNumber()), request,
                StartFlowOptions.newBuilder().requestId(requestId).ignoreAlreadyStarted(true)
                        .idReusePolicy(IdReusePolicy.DISALLOW).build());
    }

    public Optional<GradingFlow.Result> read(String gradingNumber) {
        return client.getAttributes(flowId(gradingNumber), grading.result).get(grading.result);
    }

    private static String flowId(String number) { return "grading-" + number; }
}
