import type { PendingCall } from "@carl/core";
import type { AnyMessageBlock } from "slack-web-api-client";
import { z } from "zod";
import { sheetPreview } from "./approval-sheets.js";
import { escapeSlack } from "./escape.js";

const text = z.string();
const list = z.array(text);
const mail = z.object({
  to: list.optional(),
  cc: list.optional(),
  bcc: list.optional(),
  subject: text.optional(),
  body: text.optional(),
  htmlBody: text.optional(),
  attachments: z.array(z.object({ filename: text.optional() })).optional(),
});
const dateTime = z.union([z.iso.date(), z.iso.datetime({ local: true, offset: true })]);
const guests = z.array(z.object({ email: text.min(1) }));
const eventFields = z.object({
  summary: text.optional(),
  location: text.optional(),
  description: text.optional(),
  googleMeetUrl: text.optional(),
  addGoogleMeetUrl: z.boolean().optional(),
  calendarId: text.optional(),
  startTime: dateTime.optional(),
  endTime: dateTime.optional(),
  timeZone: text.optional(),
  allDay: z.boolean().optional(),
});
const createEvent = eventFields
  .extend({
    summary: text,
    startTime: dateTime,
    day: z.iso.date().optional(),
    attendeeEmails: list.optional(),
    attendees: guests.optional(),
  })
  .refine(({ endTime, day }) => endTime !== undefined || day !== undefined);
const updateEvent = eventFields.extend({
  eventId: text.min(1),
  addedAttendeeEmails: list.optional(),
  addedAttendees: guests.optional(),
  removedAttendeeEmails: list.optional(),
});

type Field = readonly [label: string, value: string | undefined];

function mailFields(call: PendingCall) {
  const parsed = mail.safeParse(call.args);
  if (!parsed.success || "draftId" in call.args) return;
  const { to, cc, bcc, subject, body, htmlBody, attachments } = parsed.data;
  if (
    call.tool === "send_message" &&
    (!((to?.length ?? 0) + (cc?.length ?? 0) + (bcc?.length ?? 0)) ||
      subject === undefined ||
      (body ?? htmlBody) === undefined)
  )
    return;
  if (!Object.keys(parsed.data).length) return;
  const filenames = attachments?.map(({ filename }) => filename ?? "Unnamed attachment");
  return {
    fields: [
      ["To", listText(to)],
      ["Cc", listText(cc)],
      ["Bcc", listText(bcc)],
      ["Subject", subject],
      ["Body", body],
      ["HTML body", htmlBody],
      ["Attachments", listText(filenames)],
    ] satisfies Field[],
    extra:
      Boolean(attachments?.length) ||
      [to, cc, bcc].some(ambiguousList) ||
      hasExtra(call.args, parsed.data),
  };
}

function hasExtra(args: PendingCall["args"], shown: object) {
  return Object.keys(args).some((key) => !Object.hasOwn(shown, key));
}

function ambiguousList(value: string[] | undefined) {
  return value?.some((item) => /[,;<>\r\n\u2028\u2029]/u.test(item)) ?? false;
}

export function listText(value: string[] | undefined) {
  return ambiguousList(value) ? JSON.stringify(value) : value?.join(", ");
}

function when({ startTime, endTime, allDay, timeZone }: z.output<typeof eventFields>) {
  const dateOnly = allDay !== false && startTime?.length === 10 && endTime?.length === 10;
  const zone = timeZone ? ` (${timeZone})` : "";
  if (startTime === undefined && endTime === undefined) {
    return allDay === false ? `Timed event${zone}` : timeZone;
  }
  if (dateOnly && startTime && endTime) {
    return `All day, ${startTime} – ${endTime}${zone}`;
  }
  if (startTime && endTime) return `${startTime} to ${endTime}${zone}`;
  return startTime ? `Starts ${startTime}${zone}` : `Ends ${endTime ?? ""}${zone}`;
}

function guestList(emails: string[] = [], attendees: z.output<typeof guests> = []) {
  return [...emails, ...attendees.map(({ email }) => email)];
}

function eventPreview(call: PendingCall) {
  const created = call.tool === "create_event" ? createEvent.safeParse(call.args) : undefined;
  const updated = call.tool === "update_event" ? updateEvent.safeParse(call.args) : undefined;
  const event = created?.data ?? updated?.data;
  if (!event) return;
  if (updated?.data && Object.keys(event).length === 1) return;
  const people = created?.data;
  const changes = updated?.data;
  const attendeeDetails = (people?.attendees ?? changes?.addedAttendees)?.some((_, index) => {
    const raw = call.args[people ? "attendees" : "addedAttendees"];
    const attendee = Array.isArray(raw) ? raw[index] : undefined;
    return attendee !== undefined && attendee !== null && Object.keys(attendee).length > 1;
  });
  const invited = people && guestList(people.attendeeEmails, people.attendees);
  const added = changes && guestList(changes.addedAttendeeEmails, changes.addedAttendees);
  const removed = changes?.removedAttendeeEmails;
  return {
    fields: [
      ["Title", event.summary],
      ["When", when(event)],
      ["Day", people?.day],
      ["Where", event.location],
      [
        "Meeting",
        event.googleMeetUrl ?? (event.addGoogleMeetUrl ? "Create a Google Meet link" : undefined),
      ],
      ["Guests", invited?.length ? listText(invited) : undefined],
      ["Add guests", added?.length ? listText(added) : undefined],
      ["Remove guests", listText(removed)],
      ["Description", event.description],
      ["Calendar", event.calendarId],
      ["Event ID", changes?.eventId],
    ] satisfies Field[],
    extra:
      Boolean(attendeeDetails) ||
      [invited, added, removed].some(ambiguousList) ||
      (event.allDay === true && (event.startTime?.length !== 10 || event.endTime?.length !== 10)) ||
      (event.addGoogleMeetUrl !== undefined && event.googleMeetUrl !== undefined) ||
      hasExtra(call.args, event),
  };
}

export function approvalPreview(call: PendingCall) {
  if (call.kind !== "mcp") return;
  const preview =
    call.preset === "gmail" && (call.tool === "send_message" || call.tool === "create_draft")
      ? mailFields(call)
      : call.preset === "google-calendar"
        ? eventPreview(call)
        : // A Sheets server, from a preset or a URL, is matched by tool name and exact arguments.
          sheetPreview(call);
  if (!preview) return;

  let complete = !preview.extra;
  let remaining = 6_000;
  const blocks = preview.fields.flatMap(([label, value]): AnyMessageBlock[] => {
    if (value === undefined) return [];
    const overhead = label.length + 12;
    const available = remaining - overhead;
    if (available < 40) {
      complete = false;
      return [];
    }
    let shown = "";
    let length = 0;
    // Leave room for the label, code fence, and truncation notice after Slack escaping.
    for (const char of value) {
      const escaped = escapeSlack(
        char.replace(
          /[`\x00-\x09\x0b-\x1f\x7f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/u,
          "�",
        ),
      );
      if (shown.length + escaped.length > Math.min(1_500, available - 40)) break;
      if (escaped === "�" && char !== "�") complete = false;
      shown += escaped;
      length += char.length;
    }
    if (length < value.length) {
      complete = false;
      shown += `… (${String(value.length - length)} more characters)`;
    }
    remaining -= overhead + (shown || "Empty").length;
    return [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          verbatim: true,
          text: `*${label}*\n\`\`\`\n${shown || "Empty"}\n\`\`\``,
        },
      },
    ];
  });
  return { blocks, complete };
}
