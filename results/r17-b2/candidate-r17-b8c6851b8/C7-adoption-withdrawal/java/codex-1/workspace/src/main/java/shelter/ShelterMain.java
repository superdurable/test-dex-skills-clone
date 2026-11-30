package shelter;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.*;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;

public final class ShelterMain {
    private ShelterMain() {}

    public static void main(String[] args) throws Exception {
        String dexAddress = setting("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String servicesUrl = System.getenv("DEX_TEST_SERVICES_URL");
        if (servicesUrl == null || servicesUrl.isBlank()) {
            throw new IllegalArgumentException("Set DEX_TEST_SERVICES_URL to the visit service base URL");
        }
        int port = Integer.parseInt(setting("SHELTER_PORT", "8080"));
        long pollingSeconds = Long.parseLong(setting("SHELTER_POLL_SECONDS", "15"));
        if (pollingSeconds < 1 || pollingSeconds > 300) {
            throw new IllegalArgumentException("SHELTER_POLL_SECONDS must be between 1 and 300");
        }

        Duration pollInterval = Duration.ofSeconds(pollingSeconds);
        ObjectMapper json = new ObjectMapper();
        HomeVisitFlow homeVisit = new HomeVisitFlow(new VisitService(servicesUrl, json), pollInterval);
        AtomicReference<Client> clientReference = new AtomicReference<>();
        VisitJobs visits = new VisitJobs(homeVisit, clientReference::get);
        AdoptionApplicationFlow applications = new AdoptionApplicationFlow(visits, pollInterval);
        Registry registry = new Registry(List.<Flow<?>>of(homeVisit, applications));
        String cachePath = setting("SHELTER_CACHE_DIR", ".shelter-cache");

        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(cachePath, 128L << 20));
             Client client = new Client(registry, cache, new ClientOptions(dexAddress));
             Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder()
                     .serverAddress(dexAddress)
                     .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).reservedRpcTasks(8).build())
                     .build());
             ShelterController controller = new ShelterController(port, applications, visits, client, json)) {
            clientReference.set(client);
            AtomicReference<Throwable> workerFailure = new AtomicReference<>();
            Thread workerThread = new Thread(() -> {
                try {
                    worker.start();
                } catch (Throwable failure) {
                    workerFailure.set(failure);
                }
            }, "shelter-dex-worker");
            Thread shutdown = new Thread(() -> {
                controller.close();
                worker.close();
                try {
                    workerThread.join();
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                }
            }, "shelter-shutdown");
            Runtime.getRuntime().addShutdownHook(shutdown);
            workerThread.start();
            try {
                worker.waitPullRegistered(Duration.ofSeconds(30));
                controller.start();
                System.out.printf("Shelter controller on http://127.0.0.1:%d%n", controller.port());
                workerThread.join();
                if (workerFailure.get() != null) {
                    throw new IllegalStateException("Dex Worker stopped", workerFailure.get());
                }
            } finally {
                try {
                    Runtime.getRuntime().removeShutdownHook(shutdown);
                } catch (IllegalStateException shuttingDown) {
                    // The shutdown hook is already running.
                }
                worker.close();
                workerThread.join();
            }
        }
    }

    private static String setting(String name, String fallback) {
        String value = System.getenv(name);
        return value == null || value.isBlank() ? fallback : value;
    }
}
