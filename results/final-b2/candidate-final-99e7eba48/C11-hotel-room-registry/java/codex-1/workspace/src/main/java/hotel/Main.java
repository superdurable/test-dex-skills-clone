package hotel;

import io.superdurable.dex.*;
import java.util.List;
import java.util.Scanner;
import java.util.concurrent.CompletableFuture;
import java.time.Duration;

/** Interactive, transport-neutral demonstration controller. Fields are separated by |. */
public final class Main {
    public static void main(String[] args) throws Exception {
        String address = System.getenv().getOrDefault("DEX_ADDRESS", "127.0.0.1:8801");
        RoomFlow flow = new RoomFlow();
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache cache = BlobCache.open(new BlobCacheConfig(".dex-cache", 1L << 30));
        Worker worker = new Worker(registry, cache, WorkerOptions.newBuilder().serverAddress(address)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(16).build()).build());
        Client client = new Client(registry, cache, new ClientOptions(address));
        CompletableFuture<Void> result = new CompletableFuture<>();
        Thread thread = new Thread(() -> { try { worker.start(); result.complete(null); }
            catch (Throwable e) { result.completeExceptionally(e); } }, "dex-worker");
        thread.start();
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
            RoomController controller = new RoomController(client, flow, !"true".equals(System.getenv("DEX_DISABLE_PROJECTION")));
            System.out.println("Commands: register|hotel|room|STATUS|rate|notes|lastCleaned-or-empty; get|hotel|room; change|hotel|room|revision|STATUS|rate|notes|lastCleaned-or-empty; wait|hotel|room|revision; quit");
            Scanner in = new Scanner(System.in);
            while (in.hasNextLine()) {
                String[] p = in.nextLine().split("\\|", -1);
                try {
                    if (p[0].equals("quit")) break;
                    Object answer = switch (p[0]) {
                        case "register" -> controller.register(new RoomFlow.Registration(p[1], p[2], RoomFlow.Status.valueOf(p[3]), p[4], p[5], p[6].isEmpty() ? null : p[6]));
                        case "get" -> controller.getRoom(p[1], p[2]);
                        case "change" -> controller.changeRoom(p[1], p[2], new RoomFlow.Change(Long.parseLong(p[3]), RoomFlow.Status.valueOf(p[4]), p[5], p[6], p[7].isEmpty() ? null : p[7]));
                        case "wait" -> controller.waitForChange(p[1], p[2], Long.parseLong(p[3]), Duration.ofSeconds(30));
                        default -> throw new IllegalArgumentException("unknown command");
                    };
                    System.out.println(answer);
                } catch (Exception e) { System.err.println(e.getClass().getSimpleName() + ": " + e.getMessage()); }
                if (result.isCompletedExceptionally()) result.join();
            }
        } finally { worker.close(); thread.join(); client.close(); cache.close(); }
    }
}
