package com.exam.marking;

import com.exam.marking.Dtos.Sheet;
import com.exam.marking.MarkingController.*;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.Flow;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Executors;

/**
 * Starts the Worker and Client and a small JSON HTTP controller.
 * Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL, PORT (default 8080).
 *
 *   POST /sessions                        {"sessionNumber":"S1","sheets":[{"sheetId":"a","candidateNumber":"c"}]}
 *   POST /sessions/{n}/sheets             [{"sheetId":..,"candidateNumber":..}, ...]   (a burst)
 *   GET  /sessions/{n}                    counts + OPEN/ENDED
 *   GET  /gradings/{gradingNumber}        one grading job
 *   POST /gradings/{gradingNumber}/regrade
 */
public class Main {
    static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String dex = System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        String services = System.getenv("DEX_TEST_SERVICES_URL");
        if (services == null || services.isBlank()) throw new IllegalStateException("DEX_TEST_SERVICES_URL is not set");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));

        GradingFlow grading = new GradingFlow(new ScoringClient(services));
        SessionFlow session = new SessionFlow(grading);
        DexRuntime runtime = DexRuntime.start(dex, Files.createTempDirectory("marking-cache").toString(),
                List.<Flow<?>>of(session, grading));
        session.bindClient(runtime::client);
        MarkingController controller = new MarkingController(runtime, session, grading);

        HttpServer http = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        http.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        http.createContext("/", ex -> handle(ex, controller));
        http.start();
        System.out.println("marking controller listening on " + http.getAddress());
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);
            try { runtime.close(); } catch (InterruptedException ignored) { }
        }));
        runtime.workerResult().join();
    }

    record SessionBody(String sessionNumber, List<Sheet> sheets) {}

    static void handle(HttpExchange ex, MarkingController c) throws IOException {
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/|/$", "").split("/");
            String m = ex.getRequestMethod();
            if (p.length == 1 && p[0].equals("sessions") && m.equals("POST")) {
                SessionBody b = JSON.readValue(ex.getRequestBody(), SessionBody.class);
                StartOutcome o = c.startSession(b.sessionNumber(), b.sheets());
                send(ex, o == StartOutcome.STARTED ? 201 : o == StartOutcome.INVALID ? 400 : 409, Map.of("result", o));
            } else if (p.length == 3 && p[0].equals("sessions") && p[2].equals("sheets") && m.equals("POST")) {
                List<Sheet> sheets = JSON.readValue(ex.getRequestBody(), new TypeReference<List<Sheet>>() {});
                send(ex, 200, c.submitSheets(p[1], sheets));
            } else if (p.length == 2 && p[0].equals("sessions") && m.equals("GET")) {
                Optional<SessionStatus> s = c.sessionStatus(p[1]);
                if (s.isPresent()) send(ex, 200, s.get()); else send(ex, 404, Map.of("error", "unknown session"));
            } else if (p.length == 2 && p[0].equals("gradings") && m.equals("GET")) {
                var g = c.grading(p[1]);
                if (g.isPresent()) send(ex, 200, g.get()); else send(ex, 404, Map.of("error", "unknown grading"));
            } else if (p.length == 3 && p[0].equals("gradings") && p[2].equals("regrade") && m.equals("POST")) {
                RegradeOutcome o = c.regrade(p[1]);
                send(ex, o == RegradeOutcome.STARTED ? 202 : o == RegradeOutcome.UNKNOWN_GRADING ? 404 : 409, Map.of("result", o));
            } else {
                send(ex, 404, Map.of("error", "not found"));
            }
        } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
            send(ex, 400, Map.of("error", "bad json"));
        } catch (RuntimeException e) {
            e.printStackTrace();
            send(ex, 500, Map.of("error", String.valueOf(e.getMessage())));
        }
    }

    static void send(HttpExchange ex, int code, Object body) throws IOException {
        byte[] b = JSON.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, b.length);
        ex.getResponseBody().write(b);
        ex.close();
    }
}
