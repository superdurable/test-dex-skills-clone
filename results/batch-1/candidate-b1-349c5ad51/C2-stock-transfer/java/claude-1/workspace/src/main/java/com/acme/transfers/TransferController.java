package com.acme.transfers;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.util.Optional;

/**
 * The service boundary: starts a transfer and reads its state. These are the only user actions;
 * the Flow itself decides refusal, completion, and failure.
 */
public final class TransferController {

    public record TransferState(String transferId, String status, String detail) {
    }

    private final Client client;
    private final StockTransferFlow flow;

    public TransferController(Client client, StockTransferFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String flowIdFor(String transferId) {
        return "transfer-" + transferId;
    }

    /**
     * Starts the transfer. The transfer ID is the caller's stable identity, so repeating the call
     * with the same ID starts nothing new. A refusal for lack of stock is decided by the Flow and
     * shows in the state, not here. Returns the Flow ID.
     */
    public String startTransfer(StockTransferFlow.TransferRequest request) {
        String flowId = flowIdFor(request.transferId());
        client.startFlow(flow, flowId, request, StartFlowOptions.newBuilder()
                .requestId(request.transferId())
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.request, request)
                .build());
        return flowId;
    }

    /** Current state at any time; empty when no such transfer exists. */
    public Optional<TransferState> getTransferState(String transferId) {
        try {
            AttributeValues values = client.getAttributes(
                    flowIdFor(transferId), flow.status, flow.detail);
            // An accepted transfer whose first step has not yet run has no status written: in progress.
            return Optional.of(new TransferState(
                    transferId,
                    values.get(flow.status).orElse(StockTransferFlow.IN_PROGRESS),
                    values.get(flow.detail).orElse("")));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }
}
