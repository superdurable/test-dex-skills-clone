# Provided services: old catalog export and new catalog

These services are already running for this task. Call them over HTTP; do not write your own
stand-ins for them.

- Base URL: the environment variable `DEX_TEST_SERVICES_URL` (now `http://127.0.0.1:49212`). Read it at
  startup instead of hard-coding the address.
- Requests and responses are JSON (`Content-Type: application/json`). Errors return a JSON
  object with an `error` field.

## Old catalog system: export

Exports a library branch's catalog records, page by page, in a fixed order.

- The export returns records in pages of 500. Each page names the cursor of the next page; the last page has `next_cursor: null`.
- Fetching a page can take up to a minute.
- Records come in export order. A record can refer to an earlier record (`refers_to_record_number`).
- Test environment note: this test instance exports 1,200 records per branch; the real export holds up to 2 million.

### `GET /old-catalog/branches/{branch_id}/export`

Returns one page of the branch's export. Without `cursor` it returns the first page; pass the previous page's `next_cursor` to get the next one.

Duration: up to a minute.

Path parameters:

  - `branch_id`: the library branch

Query parameters:

  - `cursor` (optional): string, the `next_cursor` of the previous page; leave it out for the first page

Response (200):

```json
{
  "branch_id": "north",
  "next_cursor": "500",
  "records": [
    {
      "record_number": 20000001,
      "title": "north catalog record 20000001",
      "refers_to_record_number": null
    },
    {
      "record_number": 20000002,
      "title": "north catalog record 20000002",
      "refers_to_record_number": 20000001
    }
  ]
}
```

## New catalog

The new catalog system. It takes one record per call.

- It must receive the records in exactly the order the export returned them, because later records refer to earlier ones.
- It accepts the record number as a reference and ignores a repeated write of the same record.

### `POST /new-catalog/records`

Writes one catalog record.

Duration: under a second.

Request body fields:

  - `record_number` (required): integer, the record number from the export; a repeated write of the same record number is ignored
  - `branch_id` (optional): string, the library branch
  - `title` (required): string
  - `refers_to_record_number` (optional): integer or null, the earlier record this one refers to

A repeated call with the same `record_number` returns the original result and is not applied again.

Response (200):

```json
{
  "catalog_id": "NC-0000042",
  "record_number": 7
}
```

## Timing

Durations above are the real services' durations. This test environment runs faster than
documented so that you can try the application; design for the documented durations.
