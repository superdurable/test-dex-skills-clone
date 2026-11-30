package com.examboard.marking;

import com.examboard.marking.MarkingSessionFlow.Sheet;

import java.util.ArrayList;
import java.util.List;

/**
 * Runs one session end to end against a local Dex Server (for example {@code dexcli dev}):
 * start, station bursts, progress reads, grading lookup, and a refused sheet after the end.
 * Usage: MarkingDemo [serverAddress] [sessionNumber]
 */
public final class MarkingDemo {
    public static void main(String[] args) throws Exception {
        String server = args.length > 0 ? args[0] : "localhost:8801";
        String session = args.length > 1 ? args[1] : "demo-" + System.nanoTime();
        try (MarkingApp app = MarkingApp.start(server, System.getProperty("java.io.tmpdir") + "/marking-blobs")) {
            MarkingController controller = app.controller();
            System.out.println("start    " + controller.startSession(session, sheets("A", 3)).flowId());
            System.out.println("station  " + controller.submitSheets(session, sheets("B", 2)));
            System.out.println("progress " + controller.getSessionProgress(session).orElseThrow());
            for (int i = 0; i < 60; i++) {
                MarkingController.SessionProgress p = controller.getSessionProgress(session).orElseThrow();
                if (p.state() != MarkingController.SessionState.OPEN) {
                    System.out.println("progress " + p);
                    break;
                }
                Thread.sleep(500);
            }
            System.out.println("grading  " + controller.getGrading("marking-session-" + session + "-sheet-1").orElseThrow());
            System.out.println("late     " + controller.submitSheets(session, sheets("C", 1)));
            System.out.println("unknown  " + controller.submitSheets("no-such-session", sheets("D", 1)));
        }
    }

    private static List<Sheet> sheets(String prefix, int count) {
        List<Sheet> sheets = new ArrayList<>();
        for (int i = 1; i <= count; i++) {
            sheets.add(new Sheet(prefix + "-" + i, "station-1", "scan://" + prefix + "/" + i));
        }
        return sheets;
    }
}
