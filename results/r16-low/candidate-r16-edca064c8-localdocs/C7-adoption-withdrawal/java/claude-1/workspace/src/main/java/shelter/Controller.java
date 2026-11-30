package shelter;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Callable;
import shelter.Dtos.*;

/**
 * Minimal HTTP controller (JSON).
 *
 * <pre>
 * POST /applications                      {applicationNumber, applicant, animal}  start
 * GET  /applications/{n}                  state (incl. stoppedVisitNumber after a withdrawal)
 * POST /applications/{n}/decision         {decision: "approve"|"decline", reason}  counselor
 * POST /applications/{n}/withdrawal       applicant withdraws
 * POST /visits                            {visitNumber, applicationNumber?, applicant?, animal?}  partner starts a visit
 * GET  /visits/{v}                        visit status
 * POST /visits/{v}/cancellation           stop a visit by its number
 * </pre>
 */
public final class Controller {
    private static final ObjectMapper JSON = new ObjectMapper();
    private final Client client;
    private final AdoptionApplicationFlow applications;
    private final HomeVisitFlow visits;

    public Controller(Client client, AdoptionApplicationFlow applications, HomeVisitFlow visits) {
        this.client = client;
        this.applications = applications;
        this.visits = visits;
    }

    public HttpServer listen(int port) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
        server.createContext("/", this::handle);
        server.setExecutor(java.util.concurrent.Executors.newFixedThreadPool(16));
        server.start();
        return server;
    }

    private void handle(HttpExchange ex) throws IOException {
        int status = 200;
        Object body;
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String m = ex.getRequestMethod();
            JsonNode in = readBody(ex);
            if (p[0].equals("applications") && p.length == 1 && m.equals("POST")) {
                body = startApplication(in);
                status = 201;
            } else if (p[0].equals("applications") && p.length == 2 && m.equals("GET")) {
                body = readApplication(p[1]);
            } else if (p[0].equals("applications") && p.length == 3 && p[2].equals("decision") && m.equals("POST")) {
                String d = text(in, "decision");
                if (!"approve".equals(d) && !"decline".equals(d)) throw new Bad("decision must be approve or decline");
                body = act(p[1], stub -> client.invokeRPC(stub::decideApplication,
                        new Decision("approve".equals(d), text(in, "reason"))));
                status = ((ActionOutcome) body).accepted() ? 200 : 409;
            } else if (p[0].equals("applications") && p.length == 3 && p[2].equals("withdrawal") && m.equals("POST")) {
                body = act(p[1], stub -> client.invokeRPC(stub::withdrawApplication));
                // A withdrawal that changes nothing (already decided or withdrawn) is still a normal answer.
            } else if (p[0].equals("visits") && p.length == 1 && m.equals("POST")) {
                body = startVisit(in);
                status = 201;
            } else if (p[0].equals("visits") && p.length == 2 && m.equals("GET")) {
                body = readVisit(p[1]);
            } else if (p[0].equals("visits") && p.length == 3 && p[2].equals("cancellation") && m.equals("POST")) {
                body = cancelVisit(p[1]);
            } else {
                throw new NotFound("no such route");
            }
        } catch (Bad e) {
            status = 400;
            body = Map.of("error", e.getMessage());
        } catch (NotFound | FlowNotFoundException e) {
            status = 404;
            body = Map.of("error", String.valueOf(e.getMessage()));
        } catch (FlowAlreadyStartedException e) {
            status = 409;
            body = Map.of("error", "already exists: " + e.getMessage());
        } catch (RpcLockConflictException e) {
            status = 503;
            body = Map.of("error", "busy, retry");
        } catch (Exception e) {
            status = 500;
            body = Map.of("error", String.valueOf(e));
        }
        byte[] out = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(status, out.length);
        ex.getResponseBody().write(out);
        ex.close();
    }

    // ---- applications -----------------------------------------------------------------------

    private Object startApplication(JsonNode in) {
        ApplicationRequest req = new ApplicationRequest(
                require(in, "applicationNumber"), require(in, "applicant"), require(in, "animal"));
        applications.start(client, req);
        return readApplication(req.applicationNumber());
    }

    private ApplicationRecord readApplication(String number) {
        Optional<ApplicationRecord> rec = client.getAttributes(number, applications.application).get(applications.application);
        return rec.orElseThrow(() -> new NotFound("application " + number + " not found"));
    }

    /** Runs an RPC on the application; a finished (closed) application means the action changed nothing. */
    private ActionOutcome act(String number, RpcCall call) {
        readApplication(number); // 404 when unknown
        AdoptionApplicationFlow stub = client.newRpcStub(AdoptionApplicationFlow.class, number);
        for (int attempt = 0; ; attempt++) {
            try {
                return call.run(stub);
            } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
                return new ActionOutcome(false, readApplication(number));
            } catch (RpcLockConflictException busy) {
                if (attempt >= 8) throw busy;
                sleep(50L << Math.min(attempt, 5));
            }
        }
    }

    private interface RpcCall {
        ActionOutcome run(AdoptionApplicationFlow stub);
    }

    // ---- visits -----------------------------------------------------------------------------

    private Object startVisit(JsonNode in) {
        String number = require(in, "visitNumber");
        VisitRequest req = new VisitRequest(number, text(in, "applicationNumber"), text(in, "applicant"), text(in, "animal"));
        StartFlowOptions.Builder o = StartFlowOptions.newBuilder()
                .idReusePolicy(IdReusePolicy.ALLOW_IF_NOT_RUNNING) // a finished visit can be booked again
                .timeout(HomeVisitFlow.MAX_VISIT.plusDays(1)); // backstop; the job also ends itself at 21 days
        if (req.applicationNumber() != null) o.addAttribute(visits.applicationNumber, req.applicationNumber());
        client.startFlow(visits, number, req, o.build());
        return readVisit(number);
    }

    private Object readVisit(String number) {
        FlowInfo info = client.describeFlow(number);
        String result = client.getAttributes(number, visits.visitResult).get(visits.visitResult).orElse(null);
        Map<String, Object> m = new LinkedHashMap<>();
        m.put("visitNumber", number);
        m.put("status", result != null ? result : info.getStatus() == FlowStatus.RUNNING ? "scheduled" : "stopped");
        m.put("running", info.getStatus() == FlowStatus.RUNNING);
        return m;
    }

    private Object cancelVisit(String number) {
        try {
            client.invokeRPC(client.newRpcStub(HomeVisitFlow.class, number)::cancelVisit, "cancelled by visit team");
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
            // already over: nothing to stop
        }
        return readVisit(number);
    }

    // ---- util -------------------------------------------------------------------------------

    private static JsonNode readBody(HttpExchange ex) throws IOException {
        byte[] b = ex.getRequestBody().readAllBytes();
        return b.length == 0 ? JSON.createObjectNode() : JSON.readTree(new String(b, StandardCharsets.UTF_8));
    }

    private static String text(JsonNode n, String f) {
        return n.hasNonNull(f) ? n.get(f).asText() : null;
    }

    private static String require(JsonNode n, String f) {
        String v = text(n, f);
        if (v == null || v.isBlank()) throw new Bad(f + " is required");
        return v;
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static final class Bad extends RuntimeException {
        Bad(String m) { super(m); }
    }

    private static final class NotFound extends RuntimeException {
        NotFound(String m) { super(m); }
    }
}
