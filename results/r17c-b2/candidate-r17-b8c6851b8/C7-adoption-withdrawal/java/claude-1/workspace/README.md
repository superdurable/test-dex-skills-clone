# Adoption applications on Dex (Java)

Build: `mvn -q package`. Run: `DEX_TEST_SERVICES_URL=... DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 java -jar target/adoption-1.0.0.jar`

- `AdoptionApplicationFlow` (Flow ID = application number): visit, counselor decision, withdrawal.
- `HomeVisitFlow` (Flow ID = visit number, `HV-<application number>` for applications): book, poll, stop, 21-day limit.
- `Controller`: POST /applications, GET /applications/{n}, POST /applications/{n}/decision {approve,counselor},
  POST /applications/{n}/withdrawal, POST /home-visits, GET /home-visits/{v}, POST /home-visits/{v}/stop.
