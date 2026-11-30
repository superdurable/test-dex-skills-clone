package com.exam.marking;

import static org.junit.jupiter.api.Assertions.*;

import com.exam.marking.Dtos.*;
import com.exam.marking.MarkingController.*;
import io.superdurable.dex.Flow;
import java.nio.file.Files;
import java.util.*;
import org.junit.jupiter.api.*;

/** Needs a running Dex Server (DEX_SERVER_ADDRESS) and DEX_TEST_SERVICES_URL. */
class MarkingIntegTest {
    static DexRuntime rt;
    static MarkingController ctl;

    @BeforeAll
    static void up() throws Exception {
        GradingFlow g = new GradingFlow(new ScoringClient(System.getenv("DEX_TEST_SERVICES_URL")));
        SessionFlow s = new SessionFlow(g);
        rt = DexRuntime.start(System.getenv("DEX_SERVER_ADDRESS"), Files.createTempDirectory("c").toString(),
                List.<Flow<?>>of(s, g));
        s.bindClient(rt::client);
        ctl = new MarkingController(rt, s, g);
    }

    @AfterAll
    static void down() throws Exception {
        rt.close();
    }

    static List<Sheet> sheets(String p, int n) {
        List<Sheet> l = new ArrayList<>();
        for (int i = 0; i < n; i++) l.add(new Sheet(p + i, "cand" + i));
        return l;
    }

    SessionStatus await(String s, String state, int secs) throws Exception {
        long end = System.nanoTime() + secs * 1_000_000_000L;
        SessionStatus st = null;
        while (System.nanoTime() < end) {
            st = ctl.sessionStatus(s).orElseThrow();
            if (st.state().equals(state)) return st;
            Thread.sleep(500);
        }
        fail("session " + s + " last " + st);
        return st;
    }

    @Test
    void sessionGradesAcceptsBurstsAndEnds() throws Exception {
        String s = "T" + UUID.randomUUID().toString().substring(0, 8);
        assertEquals(StartOutcome.STARTED, ctl.startSession(s, sheets("a", 25)));
        assertEquals(StartOutcome.STARTED, ctl.startSession(s, sheets("a", 25))); // retry of the same start
        assertEquals(StartOutcome.ALREADY_EXISTS, ctl.startSession(s, sheets("a", 5)));
        var r = ctl.submitSheets(s, sheets("b", 15));
        r.values().forEach(o -> assertEquals(SheetOutcome.ACCEPTED, o));
        assertEquals(SheetOutcome.ACCEPTED, ctl.submitSheet(s, new Sheet("b1", "cand1"))); // duplicate, counted once
        SessionStatus st = ctl.sessionStatus(s).orElseThrow();
        assertTrue(st.counts().grading() <= 10, st.toString());
        st = await(s, "ENDED", 120);
        assertEquals(new Counts(0, 0, 40, 0), st.counts());
        assertEquals(SheetOutcome.ENDED, ctl.submitSheet(s, new Sheet("late", "c")));
        assertEquals(SheetOutcome.UNKNOWN_SESSION, ctl.submitSheet("nope" + s, new Sheet("late", "c")));
        GradingRecord g = ctl.grading(SessionFlow.gradingNumber(s, "a3")).orElseThrow();
        assertEquals("GRADED", g.status());
        assertEquals(RegradeOutcome.STARTED, ctl.regrade(g.gradingNumber()));
    }

    @Test
    void fullSessionTellsStationToRetry() throws Exception {
        String s = "F" + UUID.randomUUID().toString().substring(0, 8);
        assertEquals(StartOutcome.STARTED, ctl.startSession(s, sheets("a", 1)));
        int accepted = 0, full = 0;
        for (SheetOutcome o : ctl.submitSheets(s, sheets("x", 2100)).values()) {
            if (o == SheetOutcome.ACCEPTED) accepted++;
            if (o == SheetOutcome.FULL) full++;
        }
        assertTrue(full > 0, "accepted=" + accepted);
        assertTrue(ctl.sessionStatus(s).orElseThrow().counts().waiting() <= 2000);
    }
}
