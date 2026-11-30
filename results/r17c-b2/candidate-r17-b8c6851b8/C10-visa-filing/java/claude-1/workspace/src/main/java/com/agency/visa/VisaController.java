package com.agency.visa;

import com.agency.visa.Dtos.StartRequest;
import com.agency.visa.Dtos.StatusView;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Executors;

/**
 * Minimal HTTP controller (no UI).
 *
 * <pre>
 *   POST /applications                       {applicationNumber, traveler, documents[]}  start (idempotent)
 *   GET  /applications/{number}              current state
 *   POST /applications/{number}/pickup-slot  {slot}                                      traveler picks a slot
 *   GET  /applications/{number}/events       server-sent events: current state, then each change
 * </pre>
 *
 * Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), PORT (default 8080), DEX_TEST_SERVICES_URL.
 */
public class VisaController {
    private static final ObjectMapper JSON = new ObjectMapper();

    private final VisaApplicationFlow flow;
    private final Client client;

    public VisaController(VisaApplicationFlow flow, Client client) {
        this.flow = flow;
        this.client = client;
    }

    static String flowId(String applicationNumber) {
        return "visa-" + applicationNumber;
    }

    // ------------------------------------------------------------ operations

    public String start(StartRequest req) {
        if (req.applicationNumber() == null || req.applicationNumber().isBlank()
                || req.traveler() == null || req.traveler().isBlank()) {
            throw new IllegalArgumentException("applicationNumber and traveler are required");
        }
        String id = flowId(req.applicationNumber());
        try {
            client.startFlow(flow, id, req, StartFlowOptions.newBuilder()
                    .requestId("start-" + req.applicationNumber())
                    .ignoreAlreadyStarted(true)
                    .timeout(VisaApplicationFlow.LEGAL_LIMIT)
                    .addAttribute(flow.applicationNumber, req.applicationNumber())
                    .addAttribute(flow.traveler, req.traveler())
                    .addAttribute(flow.applicationStatus, VisaApplicationFlow.SUBMITTING)
                    .addAttribute(flow.statusRevision, 0L)
                    .build());
        } catch (FlowAlreadyStartedException other) {
            throw new IllegalStateException("application " + req.applicationNumber() + " already exists");
        }
        return id;
    }

    public Optional<StatusView> read(String applicationNumber) {
        String id = flowId(applicationNumber);
        try {
            AttributeValues v = client.getAttributes(id, flow.applicationNumber, flow.traveler,
                    flow.applicationStatus, flow.checkStatus, flow.caseNumber, flow.pickupSlot, flow.statusRevision);
            String flowStatus = client.describeFlow(id).getStatus().name();
            return Optional.of(new StatusView(
                    v.get(flow.applicationNumber).orElse(applicationNumber),
                    v.get(flow.traveler).orElse(null),
                    v.get(flow.applicationStatus).orElse(null),
                    v.get(flow.checkStatus).orElse(null),
                    v.get(flow.caseNumber).orElse(null),
                    v.get(flow.pickupSlot).orElse(null),
                    v.get(flow.statusRevision).orElse(0L),
                    flowStatus));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /** Returns the Flow's answer ("accepted" or "rejected: ..."). */
    public String choosePickupSlot(String applicationNumber, String slot) {
        VisaApplicationFlow stub = client.newRpcStub(VisaApplicationFlow.class, flowId(applicationNumber));
        try {
            return client.invokeRPC(stub::choosePickupSlot, slot);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            return "rejected: application is no longer active";
        } catch (RpcLockConflictException busy) {
            throw new IllegalStateException("busy, try again");
        }
    }

    // ------------------------------------------------------------ HTTP

    public static void main(String[] args) throws Exception {
        String dexAddress = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
        VisaApplicationFlow flow = new VisaApplicationFlow(Services.fromEnv());
        DexRuntime dex = DexRuntime.start(dexAddress,
                Files.createTempDirectory("visa-dex-cache").toString(), List.<Flow<?>>of(flow));
        VisaController controller = new VisaController(flow, dex.client());

        HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
        server.setExecutor(Executors.newCachedThreadPool());
        server.createContext("/", controller::route);
        server.start();
        System.out.println("visa controller listening on " + server.getAddress().getPort());
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try {
                dex.close();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }));
    }

    private void route(HttpExchange ex) throws IOException {
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String m = ex.getRequestMethod();
            if (p.length == 1 && p[0].equals("applications") && m.equals("POST")) {
                StartRequest req = JSON.readValue(ex.getRequestBody(), StartRequest.class);
                String id = start(req);
                reply(ex, 202, Map.of("flowId", id, "applicationNumber", req.applicationNumber()));
            } else if (p.length == 2 && p[0].equals("applications") && m.equals("GET")) {
                Optional<StatusView> v = read(p[1]);
                if (v.isPresent()) reply(ex, 200, v.get()); else reply(ex, 404, Map.of("error", "not found"));
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("pickup-slot") && m.equals("POST")) {
                Map<?, ?> body = JSON.readValue(ex.getRequestBody(), Map.class);
                String result = choosePickupSlot(p[1], String.valueOf(body.get("slot")));
                reply(ex, result.equals("accepted") ? 200 : 409, Map.of("result", result));
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("events") && m.equals("GET")) {
                events(ex, p[1]);
            } else {
                reply(ex, 404, Map.of("error", "unknown route"));
            }
        } catch (IllegalArgumentException e) {
            reply(ex, 400, Map.of("error", String.valueOf(e.getMessage())));
        } catch (IllegalStateException e) {
            reply(ex, 409, Map.of("error", String.valueOf(e.getMessage())));
        } catch (Exception e) {
            e.printStackTrace();
            reply(ex, 500, Map.of("error", e.getClass().getSimpleName() + ": " + e.getMessage()));
        }
    }

    /**
     * Server-sent events: the current state at once (late openers see it), then one event per visible
     * change, found by waiting for the revision attribute to grow. Quick intermediate states may be skipped.
     */
    private void events(HttpExchange ex, String applicationNumber) throws IOException {
        Optional<StatusView> first = read(applicationNumber);
        if (first.isEmpty()) {
            reply(ex, 404, Map.of("error", "not found"));
            return;
        }
        ex.getResponseHeaders().add("Content-Type", "text/event-stream");
        ex.getResponseHeaders().add("Cache-Control", "no-cache");
        ex.sendResponseHeaders(200, 0);
        try (OutputStream out = ex.getResponseBody()) {
            StatusView current = first.get();
            send(out, "status", current);
            String id = flowId(applicationNumber);
            while ("RUNNING".equals(current.flowStatus())) {
                try {
                    client.waitForAttributeMatch(id, flow.statusRevision,
                            AttributeMatch.greaterThan(current.revision()),
                            WaitForAttributeOptions.newBuilder().requestTimeout(Duration.ofSeconds(25)).build());
                } catch (RequestTimeoutException idle) {
                    out.write(": keep-alive\n\n".getBytes(StandardCharsets.UTF_8));
                    out.flush();
                    continue;
                } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                    // closed: fall through to a final read
                }
                Optional<StatusView> next = read(applicationNumber);
                if (next.isEmpty()) break;
                if (!next.get().equals(current)) send(out, "status", next.get());
                current = next.get();
                if (!"RUNNING".equals(current.flowStatus())) break;
            }
        } catch (IOException clientGone) {
            // the watcher left
        }
    }

    private static void send(OutputStream out, String event, Object data) throws IOException {
        out.write(("event: " + event + "\ndata: " + JSON.writeValueAsString(data) + "\n\n")
                .getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private static void reply(HttpExchange ex, int status, Object body) throws IOException {
        byte[] bytes = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(status, bytes.length);
        try (OutputStream out = ex.getResponseBody()) {
            out.write(bytes);
        }
    }
}
