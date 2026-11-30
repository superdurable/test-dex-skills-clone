package com.shelter.adoption;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.shelter.adoption.Dtos.*;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.Executors;

/**
 * Minimal HTTP controller (no UI).
 *
 *   POST /applications                       {applicationNumber, applicant, animal}  start an application
 *   GET  /applications/{n}                   state of the application
 *   POST /applications/{n}/decision          {approve: true|false, counselor}        counselor decides
 *   POST /applications/{n}/withdrawal                                                applicant withdraws
 *   POST /home-visits                        {visitNumber, applicationNumber?, applicant?, animal?}  start a visit directly
 *   GET  /home-visits/{v}                    state of the visit job
 *   POST /home-visits/{v}/stop                                                       stop the visit job
 */
public final class Controller {
    private final ObjectMapper json = new ObjectMapper();
    private final Client client;
    private final AdoptionApplicationFlow applications;
    private final HomeVisitFlow homeVisits;

    public Controller(Client client, AdoptionApplicationFlow applications, HomeVisitFlow homeVisits) {
        this.client = client;
        this.applications = applications;
        this.homeVisits = homeVisits;
    }

    public HttpServer serve(int port) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress(port), 0);
        server.setExecutor(Executors.newFixedThreadPool(16));
        server.createContext("/", this::handle);
        server.start();
        return server;
    }

    private void handle(HttpExchange ex) throws IOException {
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/+|/+$", "").split("/");
            String method = ex.getRequestMethod();
            if (p.length == 1 && p[0].equals("applications") && method.equals("POST")) {
                reply(ex, 200, startApplication(read(ex, AdoptionRequest.class)));
            } else if (p.length == 2 && p[0].equals("applications") && method.equals("GET")) {
                reply(ex, 200, applicationView(p[1]));
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("decision") && method.equals("POST")) {
                reply(ex, 200, decide(p[1], read(ex, Decision.class)));
            } else if (p.length == 3 && p[0].equals("applications") && p[2].equals("withdrawal") && method.equals("POST")) {
                reply(ex, 200, withdraw(p[1]));
            } else if (p.length == 1 && p[0].equals("home-visits") && method.equals("POST")) {
                reply(ex, 200, startVisit(read(ex, HomeVisitRequest.class)));
            } else if (p.length == 2 && p[0].equals("home-visits") && method.equals("GET")) {
                reply(ex, 200, visitView(p[1]));
            } else if (p.length == 3 && p[0].equals("home-visits") && p[2].equals("stop") && method.equals("POST")) {
                reply(ex, 200, stopVisit(p[1]));
            } else {
                reply(ex, 404, Map.of("error", "no such route"));
            }
        } catch (FlowNotFoundException e) {
            reply(ex, 404, Map.of("error", "not found"));
        } catch (FlowAlreadyStartedException e) {
            reply(ex, 409, Map.of("error", "already exists"));
        } catch (IllegalArgumentException e) {
            reply(ex, 400, Map.of("error", String.valueOf(e.getMessage())));
        } catch (Exception e) {
            reply(ex, 500, Map.of("error", String.valueOf(e)));
        }
    }

    private Object startApplication(AdoptionRequest request) {
        require(request.applicationNumber(), "applicationNumber");
        require(request.applicant(), "applicant");
        require(request.animal(), "animal");
        client.startFlow(applications, request.applicationNumber(), request, applications.startOptions(request));
        return applicationView(request.applicationNumber());
    }

    private ApplicationView applicationView(String n) {
        AttributeValues v = client.getAttributes(n, applications.status, applications.applicant, applications.animal,
                applications.visitNumber, applications.visitResult, applications.declineReason,
                applications.stoppedVisitNumber, applications.counselor);
        FlowInfo info = client.describeFlow(n);
        return new ApplicationView(n,
                v.get(applications.applicant).orElse(null),
                v.get(applications.animal).orElse(null),
                v.get(applications.status).orElse(AdoptionApplicationFlow.VISIT_IN_PROGRESS),
                v.get(applications.visitNumber).orElse(null),
                v.get(applications.visitResult).orElse(null),
                v.get(applications.declineReason).orElse(null),
                v.get(applications.stoppedVisitNumber).orElse(null),
                v.get(applications.counselor).orElse(null),
                info.getStatus().name());
    }

    private Object decide(String n, Decision decision) {
        AdoptionApplicationFlow stub = client.newRpcStub(AdoptionApplicationFlow.class, n);
        try {
            return client.invokeRPC(stub::decide, decision);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            return new DecisionResult("REJECTED", applicationView(n).status());
        }
    }

    private Object withdraw(String n) {
        AdoptionApplicationFlow stub = client.newRpcStub(AdoptionApplicationFlow.class, n);
        try {
            return client.invokeRPC(stub::withdraw, n);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            // Already closed: a withdrawal after the decision changes nothing.
            return new WithdrawalResult("NO_CHANGE", applicationView(n).status());
        }
    }

    private Object startVisit(HomeVisitRequest request) {
        require(request.visitNumber(), "visitNumber");
        client.startFlow(homeVisits, request.visitNumber(), request,
                homeVisits.startOptions(request, "visit-start:" + request.visitNumber()));
        return visitView(request.visitNumber());
    }

    private VisitView visitView(String visitNumber) {
        AttributeValues v = client.getAttributes(visitNumber, homeVisits.visitStatus, homeVisits.applicationNumber);
        FlowInfo info = client.describeFlow(visitNumber);
        return new VisitView(visitNumber, v.get(homeVisits.applicationNumber).orElse(null), info.getStatus().name(),
                v.get(homeVisits.visitStatus).orElse(HomeVisitFlow.BOOKING));
    }

    private Object stopVisit(String visitNumber) {
        HomeVisitFlow stub = client.newRpcStub(HomeVisitFlow.class, visitNumber);
        try {
            return client.invokeRPC(stub::stopVisit, new VisitStop("STOPPED"));
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            return new VisitStopResult("ALREADY_ENDED");
        }
    }

    private static void require(String value, String name) {
        if (value == null || value.isBlank()) throw new IllegalArgumentException(name + " is required");
    }

    private <T> T read(HttpExchange ex, Class<T> type) throws IOException {
        byte[] body = ex.getRequestBody().readAllBytes();
        return json.readValue(body.length == 0 ? "{}".getBytes(StandardCharsets.UTF_8) : body, type);
    }

    private void reply(HttpExchange ex, int code, Object body) throws IOException {
        byte[] bytes = json.writeValueAsBytes(body);
        ex.getResponseHeaders().set("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        try (var out = ex.getResponseBody()) {
            out.write(bytes);
        }
    }
}
