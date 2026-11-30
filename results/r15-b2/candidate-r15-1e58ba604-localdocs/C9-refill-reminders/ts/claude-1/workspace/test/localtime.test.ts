import assert from "node:assert/strict";
import { test } from "node:test";
import { parseLocalDateTime } from "../src/localtime.js";

test("parses zones and DST", () => {
  assert.equal(parseLocalDateTime("2026-12-01 09:00 Europe/Berlin"), Date.UTC(2026, 11, 1, 8, 0));
  assert.equal(parseLocalDateTime("2026-07-01 09:00 Europe/Berlin"), Date.UTC(2026, 6, 1, 7, 0));
  assert.equal(parseLocalDateTime("2026-12-01 09:00 Asia/Kolkata"), Date.UTC(2026, 11, 1, 3, 30));
  assert.equal(parseLocalDateTime("2026-03-29 02:30 Europe/Berlin"), Date.UTC(2026, 2, 29, 1, 30)); // gap -> 03:30 CEST
  assert.equal(parseLocalDateTime("2026-10-25 02:30 Europe/Berlin"), Date.UTC(2026, 9, 25, 0, 30)); // overlap -> earlier
});
test("unreadable", () => {
  for (const t of ["", "soon", "2026-02-30 09:00 Europe/Berlin", "2026-12-01 25:00 Europe/Berlin", "2026-12-01 09:00 Mars/Base", "2026-12-01 09:00", null, 5])
    assert.equal(parseLocalDateTime(t), undefined, String(t));
});
