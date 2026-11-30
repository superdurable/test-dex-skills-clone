package warehouse;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotFoundException;

import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.FutureTask;

public final class TransferController {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final TransferFlow.State CHECKING = TransferFlow.State.inProgress("CHECK_SOURCE_STOCK");

    public record Accepted(String transferId, String runId) {}
    public record TransferStatus(String transferId, TransferFlow.State state) {}

    private final Client client;
    private final TransferFlow flow;

    public TransferController(Client client, TransferFlow flow) {
        this.client = client;
        this.flow = flow;
    }

    public Accepted start(UUID transferId, TransferFlow.Request request) throws Exception {
        byte[] requestBytes = JSON.writeValueAsBytes(request);
        String requestId = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(requestBytes));
        String runId = client.startFlow(flow, transferId.toString(), request, StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.DISALLOW)
                .requestId(requestId)
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.state, CHECKING)
                .build());
        return new Accepted(transferId.toString(), runId);
    }

    public TransferStatus status(UUID transferId) {
        TransferFlow.State state = client.getAttributes(transferId.toString(), flow.state)
                .get(flow.state).orElse(CHECKING);
        return new TransferStatus(transferId.toString(), state);
    }

    public static void main(String[] args) throws Exception {
        try {
            run(args);
        } catch (FlowAlreadyStartedException conflict) {
            System.err.println("This transfer ID was already used with different input.");
            System.exit(2);
        } catch (FlowNotFoundException missing) {
            System.err.println("Transfer not found.");
            System.exit(3);
        } catch (IllegalArgumentException invalid) {
            System.err.println(invalid.getMessage());
            System.exit(2);
        } catch (DexServiceException unavailable) {
            System.err.println("Dex could not confirm the request (" + unavailable.getCode()
                    + "). Use the same transfer ID and arguments to retry.");
            System.exit(1);
        }
    }

    private static void run(String[] args) throws Exception {
        if (args.length == 0) {
            throw usage();
        }
        switch (args[0]) {
            case "worker", "status", "start" -> { }
            default -> throw usage();
        }
        WarehouseClient warehouse = new WarehouseClient(requiredEnvironment("DEX_TEST_SERVICES_URL"));
        TransferFlow flow = new TransferFlow(warehouse);
        Registry registry = new Registry(List.of(flow));
        String dexAddress = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String cacheDir = System.getenv().getOrDefault("DEX_CACHE_DIR", ".dex-cache");
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cacheDir, 256L << 20))) {
            if ("worker".equals(args[0])) {
                if (args.length != 1) {
                    throw usage();
                }
                runWorker(registry, cache, dexAddress);
                return;
            }
            try (Client client = new Client(registry, cache, new ClientOptions(dexAddress))) {
                TransferController controller = new TransferController(client, flow);
                Object result;
                if ("start".equals(args[0]) && (args.length == 6 || args.length == 7)) {
                    TransferFlow.Request request = new TransferFlow.Request(
                            args[2], args[3], args[4], Long.parseLong(args[5]), args.length == 7 ? args[6] : null);
                    result = controller.start(parseId(args[1]), request);
                } else if ("status".equals(args[0]) && args.length == 2) {
                    result = controller.status(parseId(args[1]));
                } else {
                    throw usage();
                }
                System.out.println(JSON.writeValueAsString(result));
            }
        }
    }

    static void runWorker(Registry registry, BlobCache cache, String dexAddress) throws Exception {
        try (Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                .serverAddress(dexAddress)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                .build())) {
            FutureTask<Void> workerResult = new FutureTask<>(() -> {
                worker.start();
                return null;
            });
            Thread workerThread = new Thread(workerResult, "dex-worker");
            Thread shutdown = new Thread(() -> {
                worker.close();
                try {
                    workerThread.join();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, "dex-worker-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(15));
                System.out.println("Warehouse transfer worker registered with Dex.");
                workerResult.get();
            } finally {
                worker.close();
                workerThread.join();
                try {
                    Runtime.getRuntime().removeShutdownHook(shutdown);
                } catch (IllegalStateException shuttingDown) {
                    // The shutdown hook already owns this shutdown.
                }
            }
        }
    }

    private static UUID parseId(String input) {
        UUID id = UUID.fromString(input);
        if (!id.toString().equalsIgnoreCase(input)) {
            throw new IllegalArgumentException("Use a standard UUID for the transfer ID");
        }
        return id;
    }

    private static String requiredEnvironment(String key) {
        String value = System.getenv(key);
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException("Set " + key + " before running the application");
        }
        return value;
    }

    private static IllegalArgumentException usage() {
        return new IllegalArgumentException("""
                Usage:
                  java -jar target/warehouse-transfer.jar worker
                  java -jar target/warehouse-transfer.jar start <uuid> <source> <destination> <product> <quantity> [note]
                  java -jar target/warehouse-transfer.jar status <uuid>
                """);
    }
}
