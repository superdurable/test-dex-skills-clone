package example.stocktransfer;

import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;

import java.util.List;
import java.util.Optional;

/** A minimal controller: start a stock transfer and read its status. */
public class StockTransferController {
    private final Client client;
    private final StockTransferFlow flow;

    public StockTransferController(final Client client, final StockTransferFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public static String transferFlowId(final String transferId) {
        return "stock-transfer-" + transferId;
    }

    /** Starts one run per transfer ID; a repeated request starts nothing new. */
    public String startTransfer(final StockTransfer transfer) {
        final String flowId = transferFlowId(transfer.transferId);
        try {
            client.startFlow(flow, flowId, transfer);
        } catch (final FlowAlreadyStartedException alreadyStarted) {
            // The transfer already runs under this ID.
        }
        return flowId;
    }

    /** Returns in-progress, completed, refused, or failed. */
    public Optional<String> readTransferStatus(final String transferId) {
        return client.getAttributes(transferFlowId(transferId), StockTransferFlow.TRANSFER_STATUS)
                .get(StockTransferFlow.TRANSFER_STATUS);
    }

    public static StockTransferController create(final String serverAddress) {
        final StockTransferFlow flow = new StockTransferFlow(new FakeWarehouseService());
        final BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-blob-cache/stock-transfers", 1L << 28));
        final Client client = new Client(
                new Registry(List.of(flow)),
                cache,
                ClientOptions.newBuilder().serverAddress(serverAddress).build());
        return new StockTransferController(client, flow);
    }
}
