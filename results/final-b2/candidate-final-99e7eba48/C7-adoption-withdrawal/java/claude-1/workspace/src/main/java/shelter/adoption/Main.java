package shelter.adoption;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import shelter.adoption.Dtos.*;

/**
 * HTTP surface over AdoptionController.
 *   POST /applications                      {applicationNumber, applicant, animal}
 *   POST /applications/{n}/withdraw         {reason}
 *   POST /applications/{n}/decision         {approve, counselor, note}
 *   GET  /applications/{n}
 *   POST /visits                            {visitNumber, applicant, animal}   (partner shelters)
 *   POST /visits/{n}/stop
 *   GET  /visits/{n}
 * Env: DEX_SERVER (default 127.0.0.1:8801), PORT (default 8080), CACHE_DIR.
 */
public final class Main {
    private static final ObjectMapper JSON = new ObjectMapper();

    public static void main(String[] args) throws Exception {
        String server = System.getenv().getOrDefault("DEX_SERVER", "127.0.0.1:8801");
        int port = Integer.parseInt(System.getenv().getOrDefault("PORT", "8080"));
        String cache = System.getenv().getOrDefault("CACHE_DIR", System.getProperty("java.io.tmpdir") + "/adoption-cache");
        DexRuntime dex = DexRuntime.start(server, cache, VisitService.fixed());
        AdoptionController controller = new AdoptionController(dex);
        HttpServer http = HttpServer.create(new InetSocketAddress(port), 0);
        http.createContext("/", ex -> handle(controller, ex));
        http.start();
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            http.stop(1);
            try { dex.close(); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }));
        System.out.println("adoption service on :" + port);
    }

    private static void handle(AdoptionController c, HttpExchange ex) throws IOException {
        int code = 200;
        Object body;
        try {
            String[] p = ex.getRequestURI().getPath().replaceAll("^/|/$", "").split("/");
            String method = ex.getRequestMethod();
            byte[] in = ex.getRequestBody().readAllBytes();
            if (p[0].equals("applications")) {
                if (method.equals("POST") && p.length == 1) {
                    ApplicationRequest r = JSON.readValue(in, ApplicationRequest.class);
                    c.submitApplication(r);
                    code = 202;
                    body = new ActionResult("ACCEPTED", null);
                } else if (method.equals("POST") && p.length == 3 && p[2].equals("withdraw")) {
                    String reason = in.length == 0 ? null : JSON.readTree(in).path("reason").asText(null);
                    body = c.withdraw(p[1], reason);
                } else if (method.equals("POST") && p.length == 3 && p[2].equals("decision")) {
                    body = c.decide(p[1], JSON.readValue(in, CounselorDecision.class));
                } else if (method.equals("GET") && p.length == 2) {
                    body = c.getApplication(p[1]);
                } else { code = 404; body = "not found"; }
            } else if (p[0].equals("visits")) {
                if (method.equals("POST") && p.length == 1) {
                    c.startVisit(JSON.readValue(in, VisitRequest.class));
                    code = 202;
                    body = new ActionResult("ACCEPTED", null);
                } else if (method.equals("POST") && p.length == 3 && p[2].equals("stop")) {
                    c.stopVisit(p[1]);
                    body = new ActionResult("ACCEPTED", null);
                } else if (method.equals("GET") && p.length == 2) {
                    body = c.getVisit(p[1]);
                } else { code = 404; body = "not found"; }
            } else { code = 404; body = "not found"; }
        } catch (FlowNotFoundException e) {
            code = 404; body = "not found";
        } catch (IllegalArgumentException | com.fasterxml.jackson.core.JsonProcessingException e) {
            code = 400; body = e.getMessage();
        } catch (RuntimeException e) {
            code = 500; body = e.getClass().getSimpleName() + ": " + e.getMessage();
        }
        byte[] out = JSON.writeValueAsString(body).getBytes(StandardCharsets.UTF_8);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, out.length);
        ex.getResponseBody().write(out);
        ex.close();
    }
}
