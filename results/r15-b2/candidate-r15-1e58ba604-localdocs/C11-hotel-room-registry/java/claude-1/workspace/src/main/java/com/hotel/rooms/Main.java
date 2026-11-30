package com.hotel.rooms;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.hotel.rooms.Dtos.RoomChange;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/**
 * Starts the Worker and Client and a minimal JSON HTTP controller.
 *
 *   POST  /rooms                                   register a room
 *   GET   /rooms/{hotel}/{room}                    read a room
 *   GET   /rooms/{hotel}/{room}/watch?after=N&timeoutSeconds=25   long-poll for a newer revision
 *   PATCH /rooms/{hotel}/{room}                    change a room
 *
 * Environment: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL (required),
 * CONTROLLER_PORT (default 8080), BLOB_CACHE_DIR (default ./blob-cache).
 */
public class Main {
    private static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String dex = env("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        int port = Integer.parseInt(env("CONTROLLER_PORT", "8080"));

        RoomFlow flow = new RoomFlow(new ExternalServices(services));
        Registry registry = new Registry(List.<Flow<?>>of(flow));
        BlobCache blobCache = BlobCache.open(new BlobCacheConfig(env("BLOB_CACHE_DIR", "blob-cache"), 1L << 28));
        Worker worker = new Worker(registry, blobCache, WorkerOptions.newBuilder()
                .serverAddress(dex)
                .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(32).build())
                .build());
        Client client = new Client(registry, blobCache, new ClientOptions(dex));
        CompletableFuture<Void> workerResult = new CompletableFuture<>();
        Thread workerThread = new Thread(() -> {
            try {
                worker.start();
                workerResult.complete(null);
            } catch (Throwable t) {
                workerResult.completeExceptionally(t);
            }
        }, "dex-worker");
        workerThread.start();
        try {
            worker.waitPullRegistered(Duration.ofSeconds(30));
        } catch (TimeoutException | RuntimeException e) {
            worker.close();
            throw e;
        }

        RoomController controller = new RoomController(client, flow);
        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.setExecutor(java.util.concurrent.Executors.newCachedThreadPool());
        http.createContext("/rooms", ex -> handle(ex, controller));
        http.start();
        System.out.println("room controller listening on 127.0.0.1:" + port);

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);              // stop admitting requests first
            try {
                worker.close();
                workerThread.join();
                client.close();
                blobCache.close();
            } catch (Exception ignored) {
                Thread.currentThread().interrupt();
            }
        }));
        workerResult.get(); // blocks; fails the process if the Worker dies
    }

    private static void handle(HttpExchange ex, RoomController c) throws IOException {
        int status;
        Object body;
        try {
            String[] p = ex.getRequestURI().getRawPath().split("/");   // "", "rooms", hotel, room, [watch]
            String method = ex.getRequestMethod();
            if (p.length == 2 && method.equals("POST")) {
                body = c.register(JSON.readValue(ex.getRequestBody(), RoomRegistration.class));
                status = 200;
            } else if (p.length >= 4) {
                String hotel = dec(p[2]), room = dec(p[3]);
                if (p.length == 4 && method.equals("GET")) {
                    body = c.get(hotel, room);
                    status = 200;
                } else if (p.length == 4 && method.equals("PATCH")) {
                    Dtos.RoomChangeResult r = c.change(hotel, room, JSON.readValue(ex.getRequestBody(), RoomChange.class));
                    body = r;
                    status = r.applied() ? 200 : 422;   // refused by a business rule, e.g. ROOM_OCCUPIED
                } else if (p.length == 5 && p[4].equals("watch") && method.equals("GET")) {
                    Map<String, String> q = query(ex.getRequestURI().getRawQuery());
                    long after = Long.parseLong(q.getOrDefault("after", "0"));
                    long secs = Math.min(55, Long.parseLong(q.getOrDefault("timeoutSeconds", "25")));
                    body = c.watch(hotel, room, after, Duration.ofSeconds(secs));
                    status = 200;
                } else {
                    status = 404;
                    body = err("not_found", "no such route");
                }
            } else {
                status = 404;
                body = err("not_found", "no such route");
            }
        } catch (RoomController.RoomNotFound e) {
            status = 404;
            body = err("room_not_found", e.getMessage());
        } catch (RoomController.RoomExistsWithDifferentDetails e) {
            status = 409;
            body = err("room_exists_with_different_details", e.getMessage());
        } catch (RoomController.TryAgain e) {
            status = 503;
            ex.getResponseHeaders().add("Retry-After", "1");
            body = err("try_again", e.getMessage());
        } catch (RoomController.InvalidRequest | com.fasterxml.jackson.core.JsonProcessingException
                 | NumberFormatException e) {
            status = 400;
            body = err("invalid_request", e.getMessage());
        } catch (RuntimeException e) {
            e.printStackTrace();
            status = 500;
            body = err("internal_error", e.getClass().getSimpleName());
        }
        byte[] out = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(status, out.length);
        ex.getResponseBody().write(out);
        ex.close();
    }

    private static Map<String, String> err(String code, String message) {
        Map<String, String> m = new LinkedHashMap<>();
        m.put("error", code);
        m.put("message", message);
        return m;
    }

    private static Map<String, String> query(String raw) {
        Map<String, String> m = new LinkedHashMap<>();
        if (raw == null) return m;
        for (String kv : raw.split("&")) {
            int i = kv.indexOf('=');
            if (i > 0) m.put(dec(kv.substring(0, i)), dec(kv.substring(i + 1)));
        }
        return m;
    }

    private static String dec(String s) {
        return URLDecoder.decode(s, StandardCharsets.UTF_8);
    }

    private static String env(String k, String d) {
        String v = System.getenv(k);
        return v == null || v.isBlank() ? d : v;
    }
}
