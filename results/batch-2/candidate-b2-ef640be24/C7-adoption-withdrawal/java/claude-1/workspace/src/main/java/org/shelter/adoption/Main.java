package org.shelter.adoption;

import java.nio.file.Files;
import java.util.Optional;

/** Walks the controller through the main journeys against a running Dex Server (default 127.0.0.1:8801). */
public final class Main {
    /** Fixed results: a visit number containing "pending" never answers, "fail" fails, others pass. */
    static final VisitService FIXED = visit -> visit.contains("pending") ? Optional.empty()
            : Optional.of(visit.contains("fail") ? "FAIL" : "PASS");

    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : "127.0.0.1:8801";
        try (DexRuntime runtime = DexRuntime.start(server,
                Files.createTempDirectory("adoption-cache").toString(), FIXED)) {
            AdoptionController c = runtime.controller;
            String run = Long.toString(System.nanoTime() % 100000);

            c.submitApplication("ok-" + run, "Ann", "Rex");
            awaitStatus(c, "ok-" + run, ApplicationFlow.AWAITING_COUNSELOR);
            System.out.println("approve  -> " + c.approve("ok-" + run, "Dr. Lee", "good home"));
            awaitStatus(c, "ok-" + run, ApplicationFlow.APPROVED);
            System.out.println("late withdraw -> " + c.withdraw("ok-" + run, "changed mind"));

            c.submitApplication("fail-" + run, "Bob", "Mia");
            awaitStatus(c, "fail-" + run, ApplicationFlow.DECLINED);
            System.out.println("failed visit -> " + c.getApplication("fail-" + run));

            c.submitApplication("pending-" + run, "Cy", "Tom");
            awaitStatus(c, "pending-" + run, ApplicationFlow.AWAITING_VISIT);
            System.out.println("withdraw during visit -> " + c.withdraw("pending-" + run, "moved away"));
            awaitStatus(c, "pending-" + run, ApplicationFlow.WITHDRAWN);
            System.out.println("withdrawn -> " + c.getApplication("pending-" + run));
            System.out.println("visit -> " + c.getHomeVisit("visit-pending-" + run));

            c.startHomeVisit("visit-partner-" + run, "Dee", "Bo");
            Thread.sleep(2000);
            System.out.println("partner visit -> " + c.getHomeVisit("visit-partner-" + run));
        }
    }

    private static void awaitStatus(AdoptionController c, String number, String status) throws InterruptedException {
        for (int i = 0; i < 100; i++) {
            if (c.getApplication(number).map(s -> status.equals(s.status())).orElse(false)) return;
            Thread.sleep(200);
        }
        throw new IllegalStateException(number + " never reached " + status + ": " + c.getApplication(number));
    }
}
