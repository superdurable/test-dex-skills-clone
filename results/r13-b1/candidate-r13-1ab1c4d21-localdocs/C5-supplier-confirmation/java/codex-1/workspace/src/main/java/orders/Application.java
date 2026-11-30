package orders;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.PullWorkerOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.Worker;
import io.superdurable.dex.WorkerOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.atomic.AtomicBoolean;

public final class Application {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final String ORDERS = "/purchase-orders";

    public record StartRequest(String purchase_order_number) {}
    public record NoteRequest(String note) {}

    public static void main(String[] args) throws Exception {
        String address = System.getenv().getOrDefault("DEX_ADDRESS", "127.0.0.1:8801");
        String cachePath = System.getenv().getOrDefault("DEX_CACHE_DIR", ".dex-cache");
        String bind = System.getenv().getOrDefault("HTTP_BIND_ADDRESS", "127.0.0.1");
        int port = Integer.parseInt(System.getenv().getOrDefault("HTTP_PORT", "8080"));

        var flow = new PurchaseOrderFlow(new FulfilmentClient(System.getenv("DEX_TEST_SERVICES_URL"), JSON));
        var registry = new Registry(List.of(flow));
        try (var cache = BlobCache.open(new BlobCacheConfig(cachePath, 64L << 20));
             var client = new Client(registry, cache, new ClientOptions(address));
             var worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(address)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build())
                     .build())) {
            var server = HttpServer.create(new InetSocketAddress(bind, port), 0);
            var executor = Executors.newFixedThreadPool(16);
            var controller = new PurchaseOrderController(client, flow);
            server.setExecutor(executor);
            server.createContext(ORDERS, exchange -> handle(exchange, controller));

            var stopping = new AtomicBoolean();
            Runnable stop = () -> {
                if (stopping.compareAndSet(false, true)) {
                    server.stop(1);
                    executor.shutdown();
                    worker.close();
                }
            };
            Thread shutdown = new Thread(stop, "purchase-order-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            var workerRun = new FutureTask<Void>(() -> {
                worker.start();
                return null;
            });
            Thread workerThread = new Thread(workerRun, "dex-worker");
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                server.start();
                System.out.println("Purchase orders listening on http://" + bind + ":" + server.getAddress().getPort());
                workerRun.get();
            } finally {
                stop.run();
                workerThread.join();
            }
        }
    }

    private static void handle(HttpExchange exchange, PurchaseOrderController controller) throws IOException {
        try (exchange) {
            try {
                route(exchange, controller);
            } catch (FlowNotFoundException | PurchaseOrderController.OrderNotFoundException missing) {
                respond(exchange, 404, Map.of("error", "Purchase order not found"));
            } catch (FlowAlreadyStartedException exists) {
                respond(exchange, 409, Map.of("error", "Purchase order already exists"));
            } catch (JsonProcessingException invalidJson) {
                respond(exchange, 400, Map.of("error", "Invalid JSON request"));
            } catch (IllegalArgumentException invalidInput) {
                respond(exchange, 400, Map.of("error", invalidInput.getMessage()));
            } catch (RpcLockConflictException busy) {
                respond(exchange, 503, Map.of("error", "The order is busy"));
            } catch (DexServiceException unavailable) {
                System.err.println("Dex request failed: " + unavailable);
                respond(exchange, 503, Map.of("error", "Dex request failed. Read the order to check its state."));
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                respond(exchange, 503, Map.of("error", "Request interrupted"));
            }
        }
    }

    private static void route(HttpExchange exchange, PurchaseOrderController controller)
            throws IOException, InterruptedException {
        String method = exchange.getRequestMethod();
        String path = exchange.getRequestURI().getPath();
        if (path.equals(ORDERS) && method.equals("POST")) {
            StartRequest input = readJson(exchange, StartRequest.class);
            respond(exchange, 201, controller.start(input.purchase_order_number()));
            return;
        }

        if (path.startsWith(ORDERS + "/")) {
            String[] parts = path.substring(ORDERS.length() + 1).split("/", -1);
            String number = parts[0];
            if (parts.length == 1 && method.equals("GET")) {
                respond(exchange, 200, controller.read(number));
                return;
            }
            if (parts.length == 2 && method.equals("POST")) {
                PurchaseOrderController.ActionResult result = switch (parts[1]) {
                    case "confirm" -> controller.confirm(number, readJson(exchange, NoteRequest.class).note());
                    case "decline" -> controller.decline(number, readJson(exchange, NoteRequest.class).note());
                    case "cancel" -> controller.cancel(number);
                    default -> null;
                };
                if (result != null) {
                    int status = result.accepted() ? (parts[1].equals("decline") ? 202 : 200) : 409;
                    respond(exchange, status, result);
                    return;
                }
            }
        }
        respond(exchange, 404, Map.of("error", "Endpoint not found"));
    }

    private static <T> T readJson(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(8193);
        if (body.length > 8192) {
            throw new IllegalArgumentException("Request body must be at most 8192 bytes");
        }
        T result = JSON.readValue(body, type);
        if (result == null) {
            throw new IllegalArgumentException("Request body must be a JSON object");
        }
        return result;
    }

    private static void respond(HttpExchange exchange, int status, Object body) throws IOException {
        byte[] payload = JSON.writeValueAsBytes(body);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, payload.length);
        exchange.getResponseBody().write(payload);
    }
}
