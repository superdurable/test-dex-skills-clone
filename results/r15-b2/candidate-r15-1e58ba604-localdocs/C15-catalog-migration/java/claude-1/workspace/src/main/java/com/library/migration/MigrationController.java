package com.library.migration;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.library.migration.Dtos.MigrationRequest;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Minimal controller (no UI).
 *   POST /migrations          {"migrationNumber": 7, "branchId": "north"}  start a migration (idempotent)
 *   GET  /migrations/{number}                                              state: read/written counts, status
 * Env: DEX_TEST_SERVICES_URL (required), DEX_SERVER_ADDRESS (default 127.0.0.1:8801), PORT (default 8080).
 */
public class MigrationController {
    private static final ObjectMapper MAPPER = new ObjectMapper();
    private static final Pattern ONE = Pattern.compile("^/migrations/(\\d{1,18})$");

    private final MigrationFlow flow;
    private final Client client;

    MigrationController(MigrationFlow flow, Client client) {
        this.flow = flow;
        this.client = client;
    }

    static String flowId(long migrationNumber) { return "migration-" + migrationNumber; }

    Map<String, Object> start(MigrationRequest req) {
        if (req.migrationNumber() <= 0 || req.branchId() == null || req.branchId().isBlank()) {
            throw new IllegalArgumentException("migrationNumber (positive) and branchId are required");
        }
        String id = flowId(req.migrationNumber());
        // The migration number is the identity: a repeated start returns the existing run.
        client.startFlow(flow, id, req, StartFlowOptions.newBuilder()
                .requestId("start-" + id)
                .ignoreAlreadyStarted(true)
                .addAttribute(flow.branchId, req.branchId()) // committed with the start, readable at once
                .build());
        Map<String, Object> state;
        try {
            state = state(req.migrationNumber());
        } catch (FlowNotFoundException notVisibleYet) { // a start is accepted, not yet readable
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("migrationNumber", req.migrationNumber());
            m.put("branchId", req.branchId());
            m.put("status", "STARTING");
            return m;
        }
        if (!req.branchId().equals(state.get("branchId"))) {
            throw new IllegalStateException("migration " + req.migrationNumber()
                    + " already exists for branch " + state.get("branchId"));
        }
        return state;
    }

    Map<String, Object> state(long migrationNumber) {
        String id = flowId(migrationNumber);
        AttributeValues v = client.getAttributes(id, flow.branchId, flow.recordsRead, flow.pagesRead,
                flow.readingFinished, flow.recordsWritten, flow.pagesWritten, flow.failure);
        FlowStatus status = client.describeFlow(id).getStatus();
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("migrationNumber", migrationNumber);
        m.put("branchId", v.get(flow.branchId).orElse(null));
        m.put("status", status.name());
        m.put("recordsRead", v.get(flow.recordsRead).orElse(0L));
        m.put("recordsWritten", v.get(flow.recordsWritten).orElse(0L));
        m.put("pagesRead", v.get(flow.pagesRead).orElse(0L));
        m.put("pagesWritten", v.get(flow.pagesWritten).orElse(0L));
        m.put("readingFinished", v.get(flow.readingFinished).orElse(false));
        v.get(flow.failure).ifPresent(f -> m.put("failure", f));
        return m;
    }

    private void handle(HttpExchange ex) throws IOException {
        int code = 200;
        Object body;
        try {
            String path = ex.getRequestURI().getPath();
            Matcher one = ONE.matcher(path);
            if ("POST".equals(ex.getRequestMethod()) && path.equals("/migrations")) {
                body = start(MAPPER.readValue(ex.getRequestBody(), MigrationRequest.class));
                code = 202;
            } else if ("GET".equals(ex.getRequestMethod()) && one.matches()) {
                body = state(Long.parseLong(one.group(1)));
            } else {
                code = 404;
                body = Map.of("error", "not found");
            }
        } catch (FlowNotFoundException e) {
            code = 404;
            body = Map.of("error", "migration not found");
        } catch (IllegalArgumentException | com.fasterxml.jackson.core.JsonProcessingException e) {
            code = 400;
            body = Map.of("error", String.valueOf(e.getMessage()));
        } catch (IllegalStateException e) {
            code = 409;
            body = Map.of("error", String.valueOf(e.getMessage()));
        } catch (RuntimeException e) {
            code = 500;
            body = Map.of("error", String.valueOf(e));
        }
        byte[] bytes = MAPPER.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        ex.getResponseBody().write(bytes);
        ex.close();
    }

    public static void main(String[] args) throws Exception {
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) {
            throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        }
        String dex = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));

        MigrationFlow flow = new MigrationFlow(new CatalogServices(services));
        DexRuntime runtime = DexRuntime.start(dex,
                Files.createTempDirectory("migration-blobcache").toString(), List.<Flow<?>>of(flow));
        MigrationController controller = new MigrationController(flow, runtime.client());

        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext("/", controller::handle);
        server.start();
        System.out.println("migration controller listening on " + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1); // stop admitting requests first
            try { runtime.close(); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }));
    }
}
