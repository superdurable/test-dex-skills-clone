package org.examboard.marking;

import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import org.examboard.marking.MarkingSessionFlow.SheetSubmission;

/** Starts the Worker, then runs a small scripted walk through the controller. Usage: MarkingApp [serverAddress] */
public final class MarkingApp {
    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        try (DexRuntime dex = DexRuntime.start(server, Files.createTempDirectory("marking-cache").toString(),
                new ScoringService.Fixed())) {
            MarkingController controller = new MarkingController(dex);
            String session = "S-" + System.currentTimeMillis();
            List<SheetSubmission> batch = new ArrayList<>();
            for (int i = 0; i < 25; i++) {
                batch.add(new SheetSubmission("sheet-" + i, "station-1", "scan://" + i));
            }
            System.out.println("start: " + controller.startSession(session, batch));
            System.out.println("submit: " + controller.submitSheet(session, new SheetSubmission("late-1", "station-2", "scan://late")));
            for (int i = 0; i < 50; i++) {
                System.out.println("session: " + controller.getSession(session));
                if (!controller.getSession(session).open()) {
                    break;
                }
                Thread.sleep(500);
            }
            System.out.println("submit after end: " + controller.submitSheet(session, new SheetSubmission("late-2", "station-2", "x")));
            System.out.println("grading: " + controller.getGrading(MarkingController.gradingNumberOf(session, "sheet-0")));
        }
    }
}
