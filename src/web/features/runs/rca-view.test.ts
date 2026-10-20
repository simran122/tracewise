import { describe, expect, it } from "vitest";
import { timelineRows } from "./rca-view.js";

describe("timelineRows", () => {
  const zone = "Asia/Kolkata";

  it("puts every event on the user's clock, the date once per day, and the gap since the last event", () => {
    const rows = timelineRows(
      [
        { at: "2026-10-18T11:37:21Z", event: "first" },
        { at: "2026-10-18T12:02:21Z", event: "second" },
        { at: "2026-10-18T12:02:31Z", event: "third" },
        { at: "2026-10-18T19:00:00Z", event: "next day in IST" },
      ],
      zone,
    );
    expect(rows.map((r) => [r.time, r.gap, r.day])).toEqual([
      ["17:07:21", null, "Sun 18 Oct"],
      ["17:32:21", "+25m", null],
      ["17:32:31", "+10s", null],
      ["00:30:00", "+6h 57m", "Mon 19 Oct"],
    ]);
    expect(rows[0]?.at).toBe("2026-10-18T11:37:21Z");
  });

  it("keeps undated and unparseable entries as written, without breaking the gaps", () => {
    const rows = timelineRows(
      [
        { event: "no time" },
        { at: "around lunch", event: "vague" },
        { at: "2026-10-18T11:00:00Z", event: "dated" },
      ],
      zone,
    );
    expect(rows.map((r) => [r.time, r.gap, r.day])).toEqual([
      [null, null, null],
      ["around lunch", null, null],
      ["16:30:00", null, "Sun 18 Oct"],
    ]);
  });
});
