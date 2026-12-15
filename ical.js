const fs = require("fs");

// Columns read from iCalendar events, in order, with their field definitions
const EVENT_FIELDS = [
  { name: "title", label: "Title", type: "String" },
  { name: "start", label: "Start", type: "Date" },
  { name: "end", label: "End", type: "Date" },
  { name: "all_day", label: "All day", type: "Bool" },
  { name: "location", label: "Location", type: "String" },
  { name: "description", label: "Description", type: "String" },
  { name: "uid", label: "UID", type: "String" },
  { name: "rrule", label: "Recurrence rule", type: "String" },
];

const unescapeText = (s) =>
  s.replace(/\\([\\;,nN])/g, (m, c) => (c === "n" || c === "N" ? "\n" : c));

const escapeText = (s) =>
  String(s)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");

/**
 * Parse an iCalendar date or date-time value. Returns the date and whether
 * it is a whole day. Times with a TZID are read as server local time.
 */
const parseDate = (value, params) => {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(
    value.trim()
  );
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (params.VALUE === "DATE" || h === undefined)
    return { date: new Date(Date.UTC(+y, +mo - 1, +d)), allDay: true };
  const date = z
    ? new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s))
    : new Date(+y, +mo - 1, +d, +h, +mi, +s);
  return { date, allDay: false };
};

/**
 * Split a content line "NAME;PARAM=x:VALUE" into its parts
 */
const parseLine = (line) => {
  // the value starts after the first colon that is not inside a quoted param
  let inQuote = false;
  let i = 0;
  for (; i < line.length; i++) {
    if (line[i] === '"') inQuote = !inQuote;
    else if (line[i] === ":" && !inQuote) break;
  }
  const [name, ...paramParts] = line.slice(0, i).split(";");
  const params = {};
  for (const p of paramParts) {
    const [k, v] = p.split("=");
    if (k) params[k.toUpperCase()] = (v || "").replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: line.slice(i + 1) };
};

const importer = {
  extensions: [".ics", ".ical"],
  mimetypes: ["text/calendar"],
  /**
   * Each VEVENT becomes a row: title, start, end, all_day, location,
   * description, uid and rrule (only the columns present in the file)
   */
  async parse(filePath, { limit } = {}) {
    const text = await fs.promises.readFile(filePath, "utf8");
    if (!/BEGIN:VCALENDAR/i.test(text))
      return { error: "Not an iCalendar file: BEGIN:VCALENDAR not found" };
    // unfold continuation lines
    const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);

    const rows = [];
    let skipped = 0;
    let ev = null;
    let depth = 0; // nested components inside a VEVENT, e.g. VALARM
    for (const line of lines) {
      if (!line) continue;
      const { name, params, value } = parseLine(line);
      if (name === "BEGIN" && value.toUpperCase() === "VEVENT") {
        ev = {};
        depth = 0;
        continue;
      }
      if (!ev) continue;
      if (name === "BEGIN") {
        depth++;
        continue;
      }
      if (name === "END" && depth > 0) {
        depth--;
        continue;
      }
      if (name === "END" && value.toUpperCase() === "VEVENT") {
        if (ev.start) rows.push(ev);
        else skipped++;
        ev = null;
        if (limit && rows.length >= limit) break;
        continue;
      }
      if (depth > 0) continue;
      switch (name) {
        case "SUMMARY":
          ev.title = unescapeText(value);
          break;
        case "DESCRIPTION":
          ev.description = unescapeText(value);
          break;
        case "LOCATION":
          ev.location = unescapeText(value);
          break;
        case "UID":
          ev.uid = value;
          break;
        case "RRULE":
          ev.rrule = value;
          break;
        case "DTSTART":
        case "DTEND": {
          const parsed = parseDate(value, params);
          if (!parsed) break;
          if (name === "DTSTART") {
            ev.start = parsed.date;
            ev.all_day = parsed.allDay;
          } else ev.end = parsed.date;
          break;
        }
      }
    }
    const present = EVENT_FIELDS.filter((f) =>
      rows.some((r) => r[f.name] !== undefined)
    );
    return {
      rows,
      columns: present.map((f) => f.name),
      fields: present,
      details: skipped
        ? `Skipped ${skipped} event(s) without a start date.`
        : undefined,
    };
  },
};

const pad = (n) => String(n).padStart(2, "0");
const fmtDate = (d) =>
  `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
const fmtDateTime = (d) =>
  `${fmtDate(d)}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(
    d.getUTCSeconds()
  )}Z`;

const toDate = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const d = v instanceof Date ? v : new Date(v.toISOString ? v.toISOString() : v);
  return isNaN(d) ? null : d;
};

// fold content lines longer than 75 characters
const fold = (line) => {
  const parts = [];
  for (let i = 0; i < line.length; i += i === 0 ? 75 : 74)
    parts.push(line.slice(i, i === 0 ? 75 : i + 74));
  return parts.join("\r\n ");
};

/**
 * The table's field for a role: the first field of one of the types whose
 * name or label is in names, else (with fallback) the nth field of the type
 */
const findField = (table, types, names, fallbackIndex) => {
  const ofType = table.fields.filter((f) => types.includes(f.type?.name));
  const byName = ofType.find(
    (f) =>
      names.includes(f.name.toLowerCase()) ||
      names.includes((f.label || "").toLowerCase())
  );
  if (byName) return byName;
  return fallbackIndex !== undefined ? ofType[fallbackIndex] : undefined;
};

const exporter = {
  extension: ".ics",
  mimetype: "text/calendar",
  /**
   * A calendar with an event for each row that has a start date
   */
  async export({ table, rows }) {
    const start = findField(table, ["Date"], ["start", "start_date", "starts", "dtstart", "start date"], 0);
    if (!start)
      throw new Error("iCalendar export needs a Date field for the event start");
    const end = findField(table, ["Date"], ["end", "end_date", "ends", "dtend", "end date"]);
    const title = findField(table, ["String"], ["title", "name", "summary", "subject"], 0);
    const allDay = findField(table, ["Bool"], ["all_day", "allday", "all day"]);
    const location = findField(table, ["String"], ["location", "place", "venue"]);
    const description = findField(table, ["String"], ["description", "details", "notes"]);
    const uid = findField(table, ["String"], ["uid", "event_uid"]);
    const rrule = findField(table, ["String"], ["rrule", "recurrence", "recurrence rule"]);
    const pk = table.pk_name;
    const stamp = fmtDateTime(new Date());

    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Saltcorn//fullcalendar plugin//EN",
      "CALSCALE:GREGORIAN",
    ];
    for (const row of rows) {
      const s = toDate(row[start.name]);
      if (!s) continue;
      const wholeDay =
        (allDay && !!row[allDay.name]) || !!start.attributes?.day_only;
      const fmt = (d) =>
        wholeDay ? `;VALUE=DATE:${fmtDate(d)}` : `:${fmtDateTime(d)}`;
      lines.push("BEGIN:VEVENT");
      lines.push(
        `UID:${(uid && row[uid.name]) || `${table.name}-${row[pk]}@saltcorn`}`
      );
      lines.push(`DTSTAMP:${stamp}`);
      lines.push(`DTSTART${fmt(s)}`);
      const e = end && toDate(row[end.name]);
      if (e) lines.push(`DTEND${fmt(e)}`);
      if (title && row[title.name] != null)
        lines.push(`SUMMARY:${escapeText(row[title.name])}`);
      if (location && row[location.name] != null && row[location.name] !== "")
        lines.push(`LOCATION:${escapeText(row[location.name])}`);
      if (description && row[description.name] != null && row[description.name] !== "")
        lines.push(`DESCRIPTION:${escapeText(row[description.name])}`);
      if (rrule && row[rrule.name]) lines.push(`RRULE:${row[rrule.name]}`);
      lines.push("END:VEVENT");
    }
    lines.push("END:VCALENDAR");
    return lines.map(fold).join("\r\n") + "\r\n";
  },
};

module.exports = { importer, exporter };
