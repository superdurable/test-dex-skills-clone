package com.agency.visa;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.exceptions.DexServiceException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.time.Duration;
import java.util.Map;
import java.util.Optional;

/**
 * Minimal HTTP face of the controller (JDK server, no UI).
 *   POST /applications                          start (body: ApplicationRequest JSON)
 *   POST /applications/{n}/pickup-slot          body: {"slot":"..."}
 *   GET  /applications/{n}                      current state
 *   GET  /applications/{n}/check-status?token=  next check status change (long poll, 204 if none)
 */
public final class Main {
    private static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String dex = System.getenv().getOrDefault("DEX_SERVER", "localhost:7233");
        DexRuntime runtime = DexRuntime.start(dex, System.getProperty("java.io.tmpdir") + "/visa-blobs",
                FixedServices.portal(), FixedServices.notifier());
        VisaController controller = new VisaController(runtime.client, runtime.flow);
        HttpServer server = HttpServer.create(new InetSocketAddress(8080), 0);
        server.createContext("/applications", ex -> {
            try {
                route(controller, ex);
            } catch (IllegalStateException | DexServiceException e) {
                send(ex, 409, Map.of("error", String.valueOf(e.getMessage())));
            } catch (Exception e) {
                send(ex, 500, Map.of("error", String.valueOf(e.getMessage())));
            }
        });
        server.start();
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try {
                runtime.close();
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }));
    }

    private static void route(VisaController c, HttpExchange ex) throws IOException {
        String[] p = ex.getRequestURI().getPath().split("/"); // "", applications, n, action
        String method = ex.getRequestMethod();
        if (p.length == 2 && method.equals("POST")) {
            var request = JSON.readValue(ex.getRequestBody(), VisaApplicationFlow.ApplicationRequest.class);
            send(ex, 202, Map.of("runId", c.start(request)));
        } else if (p.length == 3 && method.equals("GET")) {
            Optional<VisaController.ApplicationState> s = c.getState(p[2]);
            if (s.isPresent()) send(ex, 200, s.get()); else send(ex, 404, Map.of("error", "unknown application"));
        } else if (p.length == 4 && p[3].equals("pickup-slot") && method.equals("POST")) {
            Map<?, ?> body = JSON.readValue(ex.getRequestBody(), Map.class);
            c.choosePickupSlot(p[2], String.valueOf(body.get("slot")));
            send(ex, 202, Map.of("accepted", true));
        } else if (p.length == 4 && p[3].equals("check-status") && method.equals("GET")) {
            String token = query(ex.getRequestURI(), "token");
            Optional<VisaController.CheckStatusUpdate> u =
                    c.nextCheckStatusChange(p[2], token, Duration.ofSeconds(20));
            if (u.isPresent()) send(ex, 200, u.get()); else send(ex, 204, null);
        } else {
            send(ex, 404, Map.of("error", "not found"));
        }
    }

    private static String query(URI uri, String name) {
        String q = uri.getQuery();
        if (q == null) return "";
        for (String kv : q.split("&")) {
            if (kv.startsWith(name + "=")) return kv.substring(name.length() + 1);
        }
        return "";
    }

    private static void send(HttpExchange ex, int status, Object body) throws IOException {
        if (body == null) {
            ex.sendResponseHeaders(status, -1);
        } else {
            byte[] bytes = JSON.writeValueAsBytes(body);
            ex.getResponseHeaders().add("Content-Type", "application/json");
            ex.sendResponseHeaders(status, bytes.length);
            ex.getResponseBody().write(bytes);
        }
        ex.close();
    }
}
