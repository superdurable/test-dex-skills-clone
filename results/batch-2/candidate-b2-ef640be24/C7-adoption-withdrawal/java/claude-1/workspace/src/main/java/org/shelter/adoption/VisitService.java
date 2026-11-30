package org.shelter.adoption;

import java.util.Optional;

/** The external visit service. Returns empty while the visit is still going, else "PASS" or "FAIL". */
public interface VisitService {
    Optional<String> fetchVisitResult(String visitNumber);

    /** Stand-in with a fixed result: every visit passes at once. */
    static VisitService fixedPass() {
        return visitNumber -> Optional.of("PASS");
    }
}
