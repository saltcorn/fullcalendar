const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const { runInNewContext } = require("node:vm");

// Exercise the generated select callback without a database or calendar assets.
async function calendar(config, state = {}) {
  const fields = [
    { name: "start" },
    { name: "end" },
    { name: "room", is_fkey: true, attributes: { summary_field: "name" } },
    { name: "team" },
    { name: "minutes", type: { name: "Integer" } },
  ];
  const table = {
    pk_name: "id",
    getFields: () => fields,
    getRows: () => [{ id: "A&B + 1", name: "Room 1" }],
  };
  const first = (value) => value;
  const stubs = {
    "@saltcorn/data/models/table": { findOne: () => table },
    "@saltcorn/data/plugin-helper": { readState() {} },
    "@saltcorn/markup/tags": { div: first, script: first, domReady: first },
  };
  const plugin = {};
  runInNewContext(readFileSync(join(__dirname, "..", "index.js"), "utf8"), {
    module: plugin,
    require: (name) => stubs[name] || {},
  });
  const [view] = plugin.exports.viewtemplates({});
  const script = await view.run(
    1,
    "Calendar",
    {
      progressive_load: true,
      view_to_create: "Edit",
      start_field: "start",
      ...config,
    },
    state
  );
  const location = {};
  let popup;
  const { select, resources } = runInNewContext(script + "\ncalendar;", {
    document: { getElementById() {} },
    navigator: {},
    FullCalendar: {
      Calendar: function (el, options) {
        return { ...options, render() {} };
      },
    },
    URLSearchParams,
    location,
    ajax_modal: (url) => (popup = url),
  });
  const createParams = (info) => {
    select(info);
    const isPopup = config.create_display_mode === "pop-up";
    assert.equal(isPopup ? location.href : popup, undefined);
    const url = new URL(isPopup ? popup : location.href, "https://example.org");
    assert.equal(url.pathname, "/view/Edit");
    return url.searchParams;
  };
  return { select: createParams, resources };
}

test("selection overrides the filtered room and preserves the date range", async () => {
  const { select, resources } = await calendar(
    { resource_field: "room", end_field: "end" },
    { room: "old", team: "A & B", start: "old", end: "old" }
  );
  const params = select({
    startStr: "2026-05-02",
    endStr: "2026-05-05",
    resource: resources[0],
  });
  assert.deepEqual(params.getAll("room"), ["A&B + 1"]);
  assert.deepEqual(params.getAll("start"), ["2026-05-02"]);
  assert.deepEqual(params.getAll("end"), ["2026-05-05"]);
  assert.equal(params.get("team"), "A & B");
});

test("a popup carries the selected room and calculated duration", async () => {
  const { select } = await calendar({
    resource_field: "room",
    create_display_mode: "pop-up",
    switch_to_duration: true,
    duration_field: "minutes",
    duration_units: "Minutes",
  });
  const params = select({
    startStr: "2026-05-02T08:00:00+02:00",
    endStr: "2026-05-02T09:30:00+02:00",
    resource: { id: "0" },
  });
  assert.equal(params.get("room"), "0");
  assert.equal(params.get("start"), "2026-05-02T08:00:00+02:00");
  assert.equal(params.get("minutes"), "90");
});

test("a selection without a resource keeps the existing filter", async () => {
  const { select } = await calendar({ resource_field: "room" }, { room: "A" });
  assert.deepEqual(select({ startStr: "2026-05-02" }).getAll("room"), ["A"]);
});

test("a calendar without a resource field only passes the selected date", async () => {
  const { select } = await calendar({});
  const params = select({ startStr: "2026-05-02" });
  assert.deepEqual([...params], [["start", "2026-05-02"]]);
});
