package shelter.adoption;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import shelter.adoption.Dtos.*;

/** Real-server smoke test: run with a Dex dev server up. Usage: SmokeTest host:port */
public class SmokeTest {
    static final Map<String, String> results = new ConcurrentHashMap<>();

    public static void main(String[] args) throws Exception {
        String run = Long.toString(System.nanoTime() % 100000);
        VisitService service = v -> results.getOrDefault(v, VisitService.PENDING);
        try (DexRuntime dex = DexRuntime.start(args[0], "/tmp/adoption-test-cache", service)) {
            AdoptionController c = new AdoptionController(dex);
            String a1 = "A1-" + run, a2 = "A2-" + run, a3 = "A3-" + run, a4 = "A4-" + run, v5 = "PV-" + run;

            // 1 happy path, then a late withdrawal changes nothing
            results.put("HV-" + a1, "PASSED");
            c.submitApplication(new ApplicationRequest(a1, "ann", "rex"));
            c.submitApplication(new ApplicationRequest(a1, "ann", "rex")); // repeat start is harmless
            await(c, a1, "AWAITING_COUNSELOR");
            check(c.decide(a1, new CounselorDecision(true, "carol", "ok")).result().equals("ACCEPTED"), "decide");
            check(c.withdraw(a1, "late").result().equals("NO_CHANGE"), "late withdraw changes nothing");
            await(c, a1, "APPROVED");
            check(c.getApplication(a1).stoppedVisitNumber() == null, "no stopped visit on approve");

            // 2 withdrawal while visit running stops the visit
            c.submitApplication(new ApplicationRequest(a2, "bob", "tom"));
            await(c, a2, "AWAITING_VISIT");
            check(c.getVisit("HV-" + a2).state().equals("IN_PROGRESS"), "visit running");
            check(c.decide(a2, new CounselorDecision(true, "carol", null)).result().equals("NOT_ACCEPTED"), "no decision before visit");
            check(c.withdraw(a2, "changed mind").result().equals("ACCEPTED"), "withdraw accepted");
            Thread.sleep(2000);
            ApplicationView w = c.getApplication(a2);
            check(w.status().equals("WITHDRAWN"), "withdrawn: " + w);
            check(("HV-" + a2).equals(w.stoppedVisitNumber()), "stopped visit number recorded: " + w);
            check(c.getVisit("HV-" + a2).state().equals("STOPPED"), "visit stopped");

            // 3 failed visit declines
            results.put("HV-" + a3, "FAILED");
            c.submitApplication(new ApplicationRequest(a3, "cy", "kit"));
            await(c, a3, "DECLINED");

            // 4 withdrawal while waiting for the counselor
            results.put("HV-" + a4, "PASSED");
            c.submitApplication(new ApplicationRequest(a4, "di", "bo"));
            await(c, a4, "AWAITING_COUNSELOR");
            check(c.withdraw(a4, null).result().equals("ACCEPTED"), "withdraw before decision");
            Thread.sleep(1500);
            check(c.decide(a4, new CounselorDecision(true, "carol", null)).result().equals("NO_CHANGE"),
                    "decision after withdrawal changes nothing");
            System.out.println("a4: " + c.getApplication(a4));

            // 5 partner visit started directly, stopped by number
            c.startVisit(new VisitRequest(v5, null, "ed", "max"));
            check(c.getVisit(v5).state().equals("IN_PROGRESS"), "partner visit running");
            c.stopVisit(v5);
            Thread.sleep(500);
            check(c.getVisit(v5).state().equals("STOPPED"), "partner visit stopped");
            System.out.println("ALL OK");
        }
        System.exit(0);
    }

    static void await(AdoptionController c, String app, String status) throws Exception {
        for (int i = 0; i < 100; i++) {
            if (status.equals(c.getApplication(app).status())) return;
            Thread.sleep(100);
        }
        throw new AssertionError(app + " never reached " + status + ": " + c.getApplication(app));
    }

    static void check(boolean ok, String what) {
        if (!ok) throw new AssertionError(what);
        System.out.println("ok: " + what);
    }
}
