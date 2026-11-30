package hotel;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Pattern;

/**
 * Worker + Client + minimal HTTP controller.
 *
 *  POST  /rooms                          register  {hotelCode, roomNumber, rateClass, status?, housekeepingNotes?}
 *  GET   /rooms/{hotel}/{room}           read state
 *  PATCH /rooms/{hotel}/{room}           change    {status?, rateClass?, housekeepingNotes?, expectedRevision?}
 *  POST  /rooms/{hotel}/{room}/status | /rate-class | /notes | /clean   single-field conveniences
 *  GET   /rooms/{hotel}/{room}/watch?after=N&timeout=25   long-poll: returns as soon as revision > N
 *  GET   /health
 * Env: DEX_ADDRESS (default 127.0.0.1:8801), PORT (default 8080), DEX_TEST_SERVICES_URL,
 *      ROOM_ATTRIBUTE_STORE (default room_states; empty disables projection), CACHE_DIR.
 */
public class Main {
    static final ObjectMapper JSON = new ObjectMapper();
    static final Pattern CODE = Pattern.compile("[A-Za-z0-9_.-]{1,64}");

    final RoomFlow flow;
    final Client client;
    final String store;

    Main(RoomFlow flow, Client client, String store) { this.flow = flow; this.client = client; this.store = store; }

    static String flowId(String hotel, String room) { return "room~" + hotel + "~" + room; }

    public static void main(String[] args) throws Exception {
        String dex = env("DEX_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(env("PORT", "8080"));
        String store = env("ROOM_ATTRIBUTE_STORE", "room_states");
        String cache = env("CACHE_DIR", ".worker-cache");
        Files.createDirectories(Path.of(cache));

        RoomFlow flow = new RoomFlow(Services.fromEnv());
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(cache, 1L << 28));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dex)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(dex));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread wt = new Thread(() -> {
            try { worker.start(); workerResult.complete(null); } catch (Throwable t) { workerResult.completeExceptionally(t); }
        }, "dex-worker");
        wt.start();
        worker.waitPullRegistered(Duration.ofSeconds(30));

        Main app = new Main(flow, client, store);
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        http.createContext("/", app::handle);
        http.start();
        System.out.println("room controller on http://127.0.0.1:" + port);

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);
            try { worker.close(); wt.join(); } catch (Exception ignored) { }
            client.close();
            blobCache.close();
        }));
        workerResult.get(); // fail the process if the worker dies
    }

    static String env(String k, String d) { String v = System.getenv(k); return v == null ? d : v; }

    // ---------------- routing ----------------
    void handle(HttpExchange ex) throws IOException {
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String m = ex.getRequestMethod();
            if (p.length == 1 && p[0].equals("health")) { send(ex, 200, JSON.createObjectNode().put("ok", true)); return; }
            if (p.length == 1 && p[0].equals("rooms") && m.equals("POST")) { register(ex); return; }
            if (p.length >= 3 && p[0].equals("rooms")) {
                String h = p[1], r = p[2];
                if (!CODE.matcher(h).matches() || !CODE.matcher(r).matches()) { err(ex, 400, "bad hotel code or room number"); return; }
                if (p.length == 3 && m.equals("GET")) { read(ex, h, r); return; }
                if (p.length == 3 && m.equals("PATCH")) { change(ex, h, r, JSON.readTree(ex.getRequestBody())); return; }
                if (p.length == 4 && m.equals("GET") && p[3].equals("watch")) { watch(ex, h, r); return; }
                if (p.length == 4 && m.equals("POST")) {
                    JsonNode b = readBody(ex);
                    ObjectNode o = JSON.createObjectNode();
                    switch (p[3]) {
                        case "clean" -> o.put("status", "CLEAN_VACANT");
                        case "status" -> o.set("status", b.get("status"));
                        case "rate-class" -> o.set("rateClass", b.get("rateClass"));
                        case "notes" -> o.set("housekeepingNotes", b.get("housekeepingNotes"));
                        default -> { err(ex, 404, "not found"); return; }
                    }
                    if (b.has("expectedRevision")) o.set("expectedRevision", b.get("expectedRevision"));
                    change(ex, h, r, o);
                    return;
                }
            }
            err(ex, 404, "not found");
        } catch (Exception e) {
            e.printStackTrace();
            err(ex, 500, e.toString());
        }
    }

    static JsonNode readBody(HttpExchange ex) throws IOException {
        byte[] b = ex.getRequestBody().readAllBytes();
        return b.length == 0 ? JSON.createObjectNode() : JSON.readTree(b);
    }

    // ---------------- register ----------------
    void register(HttpExchange ex) throws Exception {
        JsonNode b = readBody(ex);
        String hotel = text(b, "hotelCode"), room = text(b, "roomNumber"), rate = text(b, "rateClass");
        String status = b.hasNonNull("status") ? b.get("status").asText() : "CLEAN_VACANT";
        String notes = b.hasNonNull("housekeepingNotes") ? b.get("housekeepingNotes").asText() : "";
        if (hotel == null || room == null || !CODE.matcher(hotel).matches() || !CODE.matcher(room).matches()) {
            err(ex, 400, "hotelCode and roomNumber are required (letters, digits, _ . -)"); return;
        }
        if (rate == null || rate.isBlank()) { err(ex, 400, "rateClass is required"); return; }
        if (!RoomFlow.STATUSES.contains(status)) { err(ex, 400, "status must be one of " + RoomFlow.STATUSES); return; }

        RoomFlow.Registration reg = new RoomFlow.Registration(hotel, room, status, rate, notes);
        // Request ID derived from the complete details: same details => same start (returns existing run);
        // different details => already-started error => refused.
        String requestId = "register-" + sha256(String.join("\u0001", hotel, room, status, rate, notes));
        String id = flowId(hotel, room);
        try {
            startRoom(id, reg, requestId, store);
        } catch (FlowAlreadyStartedException e) {
            err(ex, 409, "room " + hotel + "/" + room + " is already registered with different details"); return;
        } catch (DexServiceException e) {
            if (store.isBlank() || e.getMessage() == null || !e.getMessage().contains("unknown Attribute Store")) throw e;
            // This Dex server has no room_states Attribute Store configured (e.g. a dev server without PostgreSQL).
            // Keep the room working; it just is not projected to SQL. Production servers must configure the store.
            System.err.println("WARNING: Dex server has no Attribute Store \"" + store + "\"; registering " + id + " WITHOUT SQL projection");
            try {
                startRoom(id, reg, requestId, "");
            } catch (FlowAlreadyStartedException e2) {
                err(ex, 409, "room " + hotel + "/" + room + " is already registered with different details"); return;
            }
        }
        // Return once the record (with registration number) is saved. Key cards continue in the background.
        try {
            client.waitForAttributeMatch(id, flow.revision, AttributeMatch.greaterThan(0L),
                    WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(60)).build());
        } catch (RequestTimeoutException | LongPollTimeoutException e) {
            ObjectNode o = JSON.createObjectNode().put("state", "REGISTERING").put("hotelCode", hotel).put("roomNumber", room);
            o.put("detail", "registration number not saved yet; repeat the same request to continue waiting");
            send(ex, 202, o); return;
        }
        send(ex, 201, view(hotel, room));
    }

    void startRoom(String id, RoomFlow.Registration reg, String requestId, String storeName) {
        StartFlowOptions.Builder opts = StartFlowOptions.newBuilder().requestId(requestId).ignoreAlreadyStarted(true);
        if (!storeName.isBlank()) opts.configOverride(FlowConfig.newBuilder().attributeStoreNames(storeName).build());
        client.startFlow(flow, id, reg, opts.build());
    }

    // ---------------- read / watch ----------------
    void read(HttpExchange ex, String h, String r) throws IOException {
        try {
            ObjectNode v = view(h, r);
            send(ex, v.has("revision") ? 200 : 202, v);
        } catch (FlowNotFoundException e) { err(ex, 404, "room not registered"); }
    }

    /** Long poll: answers as soon as the room's revision is greater than `after`; never returns an older state. */
    void watch(HttpExchange ex, String h, String r) throws IOException {
        var q = ex.getRequestURI().getQuery();
        long after = 0; int timeout = 25;
        if (q != null) for (String kv : q.split("&")) {
            String[] x = kv.split("=", 2);
            if (x.length == 2 && x[0].equals("after")) after = Long.parseLong(x[1]);
            if (x.length == 2 && x[0].equals("timeout")) timeout = Math.max(1, Math.min(55, Integer.parseInt(x[1])));
        }
        try {
            client.waitForAttributeMatch(flowId(h, r), flow.revision, AttributeMatch.greaterThan(after),
                    WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(timeout)).build());
        } catch (RequestTimeoutException | LongPollTimeoutException e) {
            send(ex, 200, JSON.createObjectNode().put("changed", false).put("after", after)); return;
        } catch (FlowNotFoundException e) { err(ex, 404, "room not registered"); return; }
        ObjectNode v = view(h, r);
        v.put("changed", true);
        send(ex, 200, v);
    }

    /** One committed snapshot of every room attribute. */
    ObjectNode view(String h, String r) {
        List<AttributeRead<?>> reads = new java.util.ArrayList<>(List.of(flow.revision));
        reads.addAll(flow.roomColumns());
        AttributeValues v = client.getAttributes(flowId(h, r), reads);
        ObjectNode o = JSON.createObjectNode().put("hotelCode", h).put("roomNumber", r);
        if (v.get(flow.revision).isEmpty()) { o.put("state", "REGISTERING"); return o; }
        o.put("revision", v.get(flow.revision).get());
        put(o, "registrationNumber", v.get(flow.registrationNumber).orElse(null));
        put(o, "status", v.get(flow.status).orElse(null));
        put(o, "rateClass", v.get(flow.rateClass).orElse(null));
        put(o, "housekeepingNotes", v.get(flow.housekeepingNotes).orElse(null));
        put(o, "lastCleanedAt", v.get(flow.lastCleanedAt).orElse(null));
        ObjectNode kc = o.putObject("keyCard");
        put(kc, "status", v.get(flow.keyCardStatus).orElse(null));
        put(kc, "setupId", v.get(flow.keyCardSetupId).orElse(null));
        put(kc, "lockId", v.get(flow.lockId).orElse(null));
        put(kc, "encoderProfile", v.get(flow.encoderProfile).orElse(null));
        return o;
    }

    static void put(ObjectNode o, String k, String v) { if (v == null) o.putNull(k); else o.put(k, v); }

    // ---------------- change ----------------
    void change(HttpExchange ex, String h, String r, JsonNode b) throws IOException {
        RoomFlow.RoomChange c = new RoomFlow.RoomChange(
                b.hasNonNull("status") ? b.get("status").asText() : null,
                b.hasNonNull("rateClass") ? b.get("rateClass").asText() : null,
                b.hasNonNull("housekeepingNotes") ? b.get("housekeepingNotes").asText() : null,
                b.hasNonNull("expectedRevision") ? b.get("expectedRevision").asLong() : null);
        // A lock conflict records nothing, so the call can simply be repeated. A change is a patch of absolute
        // values, so repeating one whose outcome was unknown (UNAVAILABLE) applies the same values again.
        String id = flowId(h, r);
        Exception last = null;
        for (int attempt = 0; attempt < 4; attempt++) {
            try {
                RoomFlow stub = client.newRpcStub(RoomFlow.class, id);
                RoomFlow.ChangeResult res = client.invokeRPC(stub::changeRoom, c);
                ObjectNode o = JSON.createObjectNode().put("outcome", res.outcome());
                if (res.revision() != null) o.put("revision", res.revision());
                if (res.detail() != null) o.put("detail", res.detail());
                switch (res.outcome()) {
                    case "APPLIED" -> { o.set("room", view(h, r)); send(ex, 200, o); }
                    case "STALE" -> send(ex, 409, o.put("retry", true));
                    case "NOT_REGISTERED" -> send(ex, 409, o.put("retry", true));
                    default -> send(ex, 400, o);
                }
                return;
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
                err(ex, 404, "room not registered"); return;
            } catch (RpcLockConflictException e) {
                last = e; // someone else is changing this room right now
            } catch (DexServiceException e) {
                last = e; // unavailable / unknown outcome: same request ID makes a repeat safe
            }
            try { Thread.sleep(40 + ThreadLocalRandom.current().nextInt(120)); }
            catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
        }
        System.err.println("change not applied for " + id + ": " + last);
        ObjectNode o = JSON.createObjectNode().put("outcome", "TRY_AGAIN").put("retry", true)
                .put("detail", "the room is being changed by someone else; your change was NOT applied, please try again");
        send(ex, 409, o);
    }

    // ---------------- helpers ----------------
    static String text(JsonNode b, String k) { return b.hasNonNull(k) ? b.get(k).asText().trim() : null; }

    static String sha256(String s) throws Exception {
        return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(s.getBytes(StandardCharsets.UTF_8)));
    }

    static void err(HttpExchange ex, int code, String msg) throws IOException {
        send(ex, code, JSON.createObjectNode().put("error", msg));
    }

    static void send(HttpExchange ex, int code, JsonNode body) throws IOException {
        byte[] out = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, out.length);
        ex.getResponseBody().write(out);
        ex.close();
    }
}
