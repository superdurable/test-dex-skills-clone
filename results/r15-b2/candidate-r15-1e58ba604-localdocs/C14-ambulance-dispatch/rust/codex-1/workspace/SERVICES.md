# Provided services: geocoding, stations, rostering, and dispatch

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:50753`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

Three geocoding providers locate a caller's address. A station directory lists the stations nearest to a location, each station's rostering system offers a crew, and the dispatch service sends a crew out.

## Geocoding provider: Atlas Geo

Locates a free-text address.

- It answers within a few seconds to a few minutes.
- It bills by the minute while a request is open. Closing the connection ends the request and its billing.
- It sometimes fails, and it can keep failing for a while.

### `POST /geocoding/atlas-geo/locate`

Locates one address and returns its coordinates.

Duration: One lookup call answers within 3 minutes.

Request body fields:

  - `address` (required): string, the caller's address as free text
  - `incident_number` (optional): string, the incident this lookup is for

Response (200):

```json
{
  "provider": "atlas-geo",
  "latitude": 47.6062,
  "longitude": -122.3321,
  "formatted_address": "12 Harbor Street"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.

## Geocoding provider: Beacon Maps

Locates a free-text address.

- It answers within a few seconds to a few minutes.
- It bills by the minute while a request is open. Closing the connection ends the request and its billing.
- It sometimes fails, and it can keep failing for a while.

### `POST /geocoding/beacon-maps/locate`

Locates one address and returns its coordinates.

Duration: One lookup call answers within 3 minutes.

Request body fields:

  - `address` (required): string, the caller's address as free text
  - `incident_number` (optional): string, the incident this lookup is for

Response (200):

```json
{
  "provider": "beacon-maps",
  "latitude": 47.6063,
  "longitude": -122.332,
  "formatted_address": "12 Harbor Street"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.

## Geocoding provider: Compass Locate

Locates a free-text address.

- It answers within a few seconds to a few minutes.
- It bills by the minute while a request is open. Closing the connection ends the request and its billing.
- It sometimes fails, and it can keep failing for a while.

### `POST /geocoding/compass-locate/locate`

Locates one address and returns its coordinates.

Duration: One lookup call answers within 3 minutes.

Request body fields:

  - `address` (required): string, the caller's address as free text
  - `incident_number` (optional): string, the incident this lookup is for

Response (200):

```json
{
  "provider": "compass-locate",
  "latitude": 47.6061,
  "longitude": -122.3322,
  "formatted_address": "12 Harbor Street"
}
```

Failures and other results:

  - `unavailable`: HTTP 503 `{"error": "service unavailable, try again later"}`, the service is unavailable; nothing was applied.

## Station directory

Knows where every ambulance station is.

### `GET /stations/nearest`

Returns the five ambulance stations nearest to a location, nearest first.

Duration: under a second.

Query parameters:

  - `latitude` (required): number
  - `longitude` (required): number

Response (200):

```json
{
  "stations": [
    {
      "station_id": "station-12",
      "distance_km": 1.4
    },
    {
      "station_id": "station-07",
      "distance_km": 2.9
    },
    {
      "station_id": "station-31",
      "distance_km": 3.6
    },
    {
      "station_id": "station-04",
      "distance_km": 4.8
    },
    {
      "station_id": "station-19",
      "distance_km": 6.1
    }
  ]
}
```

## Station rostering systems

Each ambulance station's rostering system answers a request for a crew automatically.

- It answers within seconds to minutes with a crew and its arrival estimate; it never declines.
- Closing the connection before it answers withdraws the request, so the crew stays free.

### `POST /rostering/stations/{station_id}/crew-requests`

Asks one station for a crew for an incident and answers with the crew and its arrival estimate.

Duration: One crew request call answers within 5 minutes.

Path parameters:

  - `station_id`: the station's ID from the station directory

Request body fields:

  - `incident_number` (required): string
  - `latitude` (optional): number, the incident's location
  - `longitude` (optional): number, the incident's location

Response (200):

```json
{
  "station_id": "station-12",
  "crew_id": "station-12-crew-0042",
  "arrival_estimate_minutes": 8
}
```

## Dispatch service

Sends a crew to an incident.

- It may time out after dispatching.
- It accepts a reference chosen by the caller and drops repeats with the same reference.

### `POST /dispatch/crews`

Dispatches one crew to the incident's location.

Duration: under a few seconds.

Request body fields:

  - `reference` (required): string chosen by the caller; repeats with the same reference are dropped
  - `incident_number` (required): string
  - `station_id` (required): string
  - `crew_id` (required): string
  - `latitude` (required): number
  - `longitude` (required): number

A repeated call with the same `reference` returns the original result and is not applied again.

Response (200):

```json
{
  "dispatch_number": "DSP-000042",
  "crew_id": "station-12-crew-0042",
  "reference": "your-reference"
}
```

Failures and other results:

  - `timeout_after_apply`: HTTP 504 `{"error": "gateway timeout"}`, the call times out after the service already applied it.

## Triggering failures and other results on purpose

The services succeed with their usual answer unless you ask otherwise. To test how your
application handles a documented failure or other result, register a fault:

```bash
curl -s -X POST "$DEX_TEST_SERVICES_URL/_control/faults" -H 'Content-Type: application/json' \
  -d '{"service": "<service>", "endpoint": "<endpoint>", "mode": "<failure>", "count": 1}'
```

- `service` and `endpoint` are the names below; `mode` is one of that endpoint's failures.
- `count` fails the next N matching calls; `for` (such as `"2h"`) instead fails every matching
  call that starts within that time from now. Give one of them. A failure that changes
  nothing answers at once.
- `match` (optional) limits the fault to calls whose request fields equal the given values,
  such as `{"reference": "abc"}`.
- `GET /_control/faults` lists active faults; `DELETE /_control/faults` removes them.

| Service | Endpoint | Failures |
| --- | --- | --- |
| `atlas_geo` | `locate` | `unavailable` |
| `beacon_maps` | `locate` | `unavailable` |
| `compass_locate` | `locate` | `unavailable` |
| `dispatch` | `dispatch_crew` | `timeout_after_apply` |

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
