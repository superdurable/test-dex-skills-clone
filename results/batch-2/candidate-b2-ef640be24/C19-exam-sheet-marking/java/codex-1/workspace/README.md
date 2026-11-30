# Marking prototype (incomplete)

This directory contains a Java Dex grading Flow and a small Java client boundary.
The fixed scoring function returns 80. Build with `mvn package` (Java 17 or
newer). The controller requires an already configured Dex `Client`, registry,
worker, and `GradingFlow` instance; runtime bootstrap is not implemented.

This is not a working marking-session application. Session admission,
queueing, the ten-sheet concurrency limit, automatic shutdown, state counts,
and regrading are not implemented. Do not use the standalone grading entry
point as a substitute for session admission: it does not enforce the license.
The code has not been exercised against a Dex Server.
