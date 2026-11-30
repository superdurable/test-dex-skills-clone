package org.examboard.marking;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;
import org.examboard.marking.MarkingController.SubmitOutcome;
import org.examboard.marking.MarkingSessionFlow.SheetSubmission;
import org.examboard.marking.MarkingTypes.SessionCounts;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.MethodOrderer;
import org.junit.jupiter.api.Order;
import org.junit.jupiter.api.TestMethodOrder;
import org.junit.jupiter.api.Test;

/** Needs a running Dex Server: DEX_SERVER_ADDRESS (default 127.0.0.1:8801). */
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
class MarkingSessionIntegTest {

    /** Fake scoring service: holds every call until released, and records peak concurrency. */
    static final class GatedScoring implements ScoringService {
        volatile CountDownLatch gate = new CountDownLatch(0);
        final AtomicInteger running = new AtomicInteger();
        final AtomicInteger peak = new AtomicInteger();

        @Override
        public ScoreResult scoreSheet(String key, String sheetId, String imageRef) {
            int now = running.incrementAndGet();
            peak.accumulateAndGet(now, Math::max);
            try {
                gate.await();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                running.decrementAndGet();
            }
            return new ScoreResult(50, 100);
        }
    }

    static GatedScoring scoring = new GatedScoring();
    static DexRuntime dex;
    static MarkingController controller;

    @BeforeAll
    static void start() throws Exception {
        dex = DexRuntime.start(System.getenv().getOrDefault("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
                Files.createTempDirectory("marking-test-cache").toString(), scoring);
        controller = new MarkingController(dex);
    }

    @AfterAll
    static void stop() throws Exception {
        dex.close();
    }

    static List<SheetSubmission> sheets(String prefix, int n) {
        List<SheetSubmission> list = new ArrayList<>();
        for (int i = 0; i < n; i++) {
            list.add(new SheetSubmission(prefix + i, "st", "img"));
        }
        return list;
    }

    static SessionCounts awaitCounts(String session, long grading, long waiting) throws Exception {
        long deadline = System.nanoTime() + 60_000_000_000L;
        SessionCounts last = null;
        while (System.nanoTime() < deadline) {
            last = controller.getSession(session).counts();
            if (last.grading() == grading && last.waiting() == waiting) {
                return last;
            }
            Thread.sleep(100);
        }
        fail("expected grading=" + grading + " waiting=" + waiting + " but was " + last);
        return last;
    }

    static void awaitEnded(String session) throws Exception {
        long deadline = System.nanoTime() + 120_000_000_000L;
        while (System.nanoTime() < deadline) {
            if (!controller.getSession(session).open()) {
                return;
            }
            Thread.sleep(100);
        }
        fail("session did not end: " + controller.getSession(session));
    }

    @Test
    @Order(1)
    void limitsConcurrencyAcceptsBurstsAndEnds() throws Exception {
        String session = "T-" + UUID.randomUUID();
        scoring.gate = new CountDownLatch(1);
        scoring.peak.set(0);
        assertEquals(MarkingController.StartOutcome.STARTED, controller.startSession(session, sheets("a", 25)));
        awaitCounts(session, 10, 15);
        assertEquals(SubmitOutcome.ACCEPTED, controller.submitSheet(session, new SheetSubmission("late", "st", "img")));
        awaitCounts(session, 10, 16);
        long until = System.nanoTime() + 30_000_000_000L;
        while (scoring.running.get() < 10 && System.nanoTime() < until) {
            Thread.sleep(50);
        }
        Thread.sleep(500); // give an eleventh call a chance to appear if the limit were broken
        assertEquals(10, scoring.running.get());
        scoring.gate.countDown();
        awaitEnded(session);
        SessionCounts end = controller.getSession(session).counts();
        assertEquals(new SessionCounts(26, 0, 0, 0), end);
        assertEquals(10, scoring.peak.get());
        assertEquals(SubmitOutcome.SESSION_ENDED, controller.submitSheet(session, new SheetSubmission("x", "st", "img")));
        assertEquals("GRADED", controller.getGrading(MarkingController.gradingNumberOf(session, "a0")).status());
    }

    @Test
    @Order(2)
    void refusesSheetsWhenTwoThousandWait() throws Exception {
        String session = "T-" + UUID.randomUUID();
        scoring.gate = new CountDownLatch(1);
        controller.startSession(session, sheets("b", 2000));
        awaitCounts(session, 10, 1990);
        for (int i = 0; i < 10; i++) {
            assertEquals(SubmitOutcome.ACCEPTED, controller.submitSheet(session, new SheetSubmission("c" + i, "st", "img")));
        }
        assertEquals(SubmitOutcome.SEND_AGAIN_LATER, controller.submitSheet(session, new SheetSubmission("over", "st", "img")));
        assertTrue(controller.getSession(session).open());
        // Ending a 2,010-sheet session takes minutes on a laptop; stop it instead (operator action).
        dex.client().stopFlow(MarkingTypes.sessionFlowId(session));
        scoring.gate.countDown();
        assertFalse(controller.getSession(session).open());
        assertEquals(SubmitOutcome.SESSION_ENDED, controller.submitSheet(session, new SheetSubmission("z", "st", "img")));
    }
}
