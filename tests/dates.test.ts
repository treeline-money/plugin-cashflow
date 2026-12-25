import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, everyDays, everyMonths, fromDay, toDay } from "../src/dates.ts";

// West and east of London, both sides of the date line, and a zone where the
// clocks change at midnight, so that one day a year has none.
const ZONES = ["America/Denver", "America/Los_Angeles", "UTC", "Europe/Berlin", "Asia/Kolkata", "Pacific/Auckland", "Pacific/Pago_Pago", "America/Santiago"];

function everywhere(name: string, check: () => void) {
  for (const zone of ZONES) {
    test(`${name} (${zone})`, () => {
      process.env.TZ = zone;
      check();
    });
  }
}

everywhere("a day stays the same day", () => {
  for (let date = fromDay("2026-01-01"), n = 0; n < 1000; n++, date = addDays(date, 1)) {
    const expected = new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
    assert.equal(toDay(date), expected);
    assert.equal(toDay(fromDay(expected)), expected);
  }
});

everywhere("a paycheck every other Friday stays on Friday", () => {
  const days = everyDays(fromDay("2027-01-01"), 14, 12);
  assert.equal(days.length, 27);
  assert.deepEqual(days.slice(4, 7), ["2027-02-26", "2027-03-12", "2027-03-26"]);
  for (const day of days) assert.equal(fromDay(day).getDay(), 5, day);
});

everywhere("rent on the 1st stays on the 1st", () => {
  assert.deepEqual(everyMonths(2026, 10, 1, 1, 4), ["2026-11-01", "2026-12-01", "2027-01-01", "2027-02-01"]);
});

everywhere("the last day of the month follows the month", () => {
  assert.deepEqual(everyMonths(2027, 0, 0, 1, 3), ["2027-01-31", "2027-02-28", "2027-03-31"]);
  assert.deepEqual(everyMonths(2026, 10, 0, 3, 6), ["2026-11-30", "2027-02-28"]);
});

everywhere("quarterly and annual items", () => {
  assert.deepEqual(everyMonths(2026, 11, 15, 3, 3), ["2026-12-15"]);
  assert.deepEqual(everyMonths(2026, 11, 15, 12, 24), ["2026-12-15", "2027-12-15"]);
  // Extending from December goes past the end of the year.
  assert.deepEqual(everyMonths(2026, 12, 15, 1, 2), ["2027-01-15", "2027-02-15"]);
});
