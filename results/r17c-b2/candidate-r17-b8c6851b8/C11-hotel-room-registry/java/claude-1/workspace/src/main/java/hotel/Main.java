package hotel;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import hotel.RoomDtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;

/**
 * Minimal controller: starts the Dex worker and exposes every user action over HTTP.
 *
 *   POST  /rooms                          register (manager)
 *   PATCH /rooms/{hotel}/{room}           change (front desk / housekeeping)
 *   GET   /rooms/{hotel}/{room}           read state
 *   GET   /rooms/{hotel}/{room}/watch?after=N   long-poll: returns once revision > N (front-desk screen)
 *
 * Env: DEX_TEST_SERVICES_URL (required), DEX_SERVER_ADDRESS (default localhost:8801),
 *      PORT (default 8080), BLOB_CACHE_DIR.
 */
public class Main {
    static final ObjectMapper JSON = new ObjectMapper();
    static final java.util.regex.Pattern SAFE = java.util.regex.Pattern.compile("[A-Za-z0-9-]+");
    static RoomFlow flow;
    static Client client;

    public static void main(String[] args) throws Exception {
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        String dex = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "localhost:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
        String cache = System.getenv().getOrDefault("BLOB_CACHE_DIR",
                System.getProperty("java.io.tmpdir") + "/room-state-blobs");

        flow = new RoomFlow(services);
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cache, 1L << 30));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dex)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).build())
                .build());
        client = new Client(registry, blobCache, new ClientOptions(dex));
        CompletableFuture<Void> workerDone = new CompletableFuture<>();
        Thread wt = new Thread(() -> {
            try { worker.start(); workerDone.complete(null); } catch (Throwable t) { workerDone.completeExceptionally(t); }
        }, "dex-worker");
        wt.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));
        if (workerDone.isCompletedExceptionally()) workerDone.join();

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.setExecutor(Executors.newCachedThreadPool());
        server.createContext("/", Main::handle);
        server.start();
        System.out.println("room-state controller listening on " + server.getAddress());
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try { worker.close(); wt.join(); client.close(); blobCache.close(); } catch (Exception ignored) { }
        }));
        workerDone.join();
    }

    // ---------------- routing ----------------

    static void handle(HttpExchange ex) {
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/|/$", "").split("/");
            String m = ex.getRequestMethod();
            if (p.length == 1 && p[0].equals("rooms") && m.equals("POST")) {
                register(ex, JSON.readValue(ex.getRequestBody(), RegisterRoom.class));
            } else if (p.length >= 3 && p[0].equals("rooms")) {
                String hotel = p[1], room = p[2];
                if (p.length == 3 && m.equals("GET")) read(ex, hotel, room);
                else if (p.length == 3 && m.equals("PATCH")) change(ex, hotel, room, JSON.readValue(ex.getRequestBody(), ChangeRoom.class));
                else if (p.length == 4 && p[3].equals("watch") && m.equals("GET")) watch(ex, hotel, room);
                else send(ex, 404, Map.of("error", "not found"));
            } else if (p.length == 1 && p[0].equals("health")) {
                send(ex, 200, Map.of("ok", true));
            } else {
                send(ex, 404, Map.of("error", "not found"));
            }
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            send(ex, 400, Map.of("error", "invalid JSON body"));
        } catch (Exception e) {
            e.printStackTrace();
            send(ex, 500, Map.of("error", String.valueOf(e)));
        }
    }

    // ---------------- actions ----------------

    static void register(HttpExchange ex, RegisterRoom in) throws Exception {
        if (blank(in.hotelCode()) || blank(in.roomNumber()) || blank(in.rateClass())
                || !SAFE.matcher(in.hotelCode()).matches() || !SAFE.matcher(in.roomNumber()).matches()) {
            send(ex, 400, Map.of("error", "hotelCode, roomNumber (letters, digits, \"-\" only) and rateClass are required"));
            return;
        }
        String status = in.status() == null ? "NEEDS_CLEANING" : in.status(); // assumption: new rooms await cleaning
        if (!RoomDtos.STATUSES.contains(status)) {
            send(ex, 400, Map.of("error", "unknown status " + status));
            return;
        }
        RegisterRoom d = new RegisterRoom(in.hotelCode(), in.roomNumber(), in.rateClass(),
                in.housekeepingNotes() == null ? "" : in.housekeepingNotes(), status);
        String flowId = RoomFlow.flowId(d.hotelCode(), d.roomNumber());
        // The request ID is derived from the complete details: the same details are the same
        // logical start (returns the existing room, key cards are set up once); different details
        // under the same room get a different ID and the DISALLOW reuse policy refuses them.
        String requestId = "register-" + sha256(JSON.writeValueAsString(d));
        try {
            client.startFlow(flow, flowId, d, StartFlowOptions.newBuilder()
                    .requestId(requestId).ignoreAlreadyStarted(true)
                    .idReusePolicy(IdReusePolicy.DISALLOW)
                    .configOverride(storeConfig())
                    .build());
        } catch (FlowAlreadyStartedException e) {
            send(ex, 409, Map.of("error", "room already registered with different details"));
            return;
        }
        // Return as soon as the record with its registration number is saved (revision >= 1);
        // key-card setup continues in the background and is added later.
        try {
            client.waitForAttributeMatch(flowId, flow.revision, AttributeMatch.greaterThanOrEqual(1L),
                    WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(60)).build());
        } catch (RequestTimeoutException e) {
            send(ex, 504, Map.of("error", "registration still in progress; repeat the same request"));
            return;
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException e) {
            send(ex, 502, Map.of("error", "registration failed"));
            return;
        }
        send(ex, 200, view(d.hotelCode(), d.roomNumber()).orElseThrow());
    }

    static void change(HttpExchange ex, String hotel, String room, ChangeRoom c) throws Exception {
        String flowId = RoomFlow.flowId(hotel, room);
        try {
            RoomFlow stub = client.newRpcStub(RoomFlow.class, flowId);
            // Locked RPC: concurrent changes are serialized. A lock conflict happens before the handler
            // runs, so retrying with a short backoff is safe; only then is the person told to try again.
            for (int attempt = 1; ; attempt++) {
                try {
                    client.invokeRPC(stub::changeRoom, c);
                    break;
                } catch (RpcLockConflictException e) {
                    if (attempt == 5) throw e;
                    Thread.sleep(50L * attempt + (long) (Math.random() * 100));
                }
            }
        } catch (RpcLockConflictException e) {
            send(ex, 409, Map.of("error", "room is busy, your change was NOT applied; try again"));
            return;
        } catch (WorkerInvocationException e) {
            send(ex, 400, Map.of("error", String.valueOf(e.getWorkerErrorDetail())));
            return;
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            send(ex, 404, Map.of("error", "unknown room"));
            return;
        } catch (RequestTimeoutException | FlowClosingException e) {
            send(ex, 503, Map.of("error", "change may not have been applied; check the room and try again"));
            return;
        } catch (DexServiceException e) {
            send(ex, 503, Map.of("error", "change was not applied; try again"));
            return;
        }
        send(ex, 200, view(hotel, room).orElseThrow());
    }

    static void read(HttpExchange ex, String hotel, String room) throws Exception {
        Optional<RoomView> v = view(hotel, room);
        if (v.isEmpty()) send(ex, 404, Map.of("error", "unknown room"));
        else send(ex, 200, v.get());
    }

    /** Long poll for the front-desk screen: answers when revision > after, 204 after 25s of quiet. */
    static void watch(HttpExchange ex, String hotel, String room) throws Exception {
        long after = 0;
        String q = ex.getRequestURI().getQuery();
        if (q != null) for (String kv : q.split("&")) if (kv.startsWith("after=")) after = Long.parseLong(kv.substring(6));
        try {
            client.waitForAttributeMatch(RoomFlow.flowId(hotel, room), flow.revision, AttributeMatch.greaterThan(after),
                    WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(25)).build());
        } catch (RequestTimeoutException e) {
            ex.sendResponseHeaders(204, -1);
            ex.close();
            return;
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            send(ex, 404, Map.of("error", "unknown room"));
            return;
        }
        read(ex, hotel, room); // reads the latest committed state, which may be newer than the awaited revision
    }

    // ---------------- helpers ----------------

    static Optional<RoomView> view(String hotel, String room) {
        AttributeValues v;
        try {
            v = client.getAttributes(RoomFlow.flowId(hotel, room), flow.status, flow.rateClass, flow.housekeepingNotes,
                    flow.lastCleanedAt, flow.registrationNumber, flow.keyCardStatus, flow.keyCardSetupId,
                    flow.keyCardLockId, flow.keyCardEncoderProfile, flow.revision);
        } catch (FlowNotFoundException e) {
            return Optional.empty();
        }
        if (v.get(flow.revision).isEmpty()) return Optional.empty(); // not yet registered
        KeyCardResult k = v.get(flow.keyCardSetupId).isEmpty() ? null : new KeyCardResult(
                v.get(flow.keyCardSetupId).get(), v.get(flow.keyCardLockId).orElse(null),
                v.get(flow.keyCardEncoderProfile).orElse(null));
        return Optional.of(new RoomView(hotel, room, v.get(flow.status).orElse(null), v.get(flow.rateClass).orElse(null),
                v.get(flow.housekeepingNotes).orElse(""), v.get(flow.lastCleanedAt).orElse(null),
                v.get(flow.registrationNumber).orElse(null), v.get(flow.keyCardStatus).orElse(null), k,
                v.get(flow.revision).get()));
    }

    /** Attribute Store sync into room_states; ATTRIBUTE_STORE=none disables it (e.g. no PostgreSQL available). */
    static FlowConfig storeConfig() {
        String name = System.getenv().getOrDefault("ATTRIBUTE_STORE", RoomFlow.STORE);
        FlowConfig.Builder b = FlowConfig.newBuilder();
        if (!name.isBlank() && !name.equals("none")) b.attributeStoreNames(name);
        return b.build();
    }

    static boolean blank(String s) { return s == null || s.isBlank(); }

    static String sha256(String s) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8)));
    }

    static void send(HttpExchange ex, int code, Object body) {
        try {
            byte[] b = JSON.writeValueAsBytes(body);
            ex.getResponseHeaders().set("Content-Type", "application/json");
            ex.sendResponseHeaders(code, b.length);
            ex.getResponseBody().write(b);
        } catch (Exception ignored) {
        } finally {
            ex.close();
        }
    }
}
