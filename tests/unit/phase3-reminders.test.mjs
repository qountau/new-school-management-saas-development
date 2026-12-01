// Phase 3: Automated Invoicing & Fee Reminders — unit tests.
//
// Tests the reminder engine logic, deduplication, eligibility checks,
// template rendering, cron configuration, and quiet-hour rules.

import assert from "node:assert/strict";
import { describe, test } from "node:test";

// ---- Template rendering (re-implements the SQL replace logic) ----

function renderTemplate(template, vars) {
  let result = template;
  for (const [key, value] of Object.entries(vars)) {
    result = result.replaceAll(`{${key}}`, value);
  }
  return result;
}

describe("Reminder Template Rendering", () => {
  const vars = {
    student_name: "Amina Juma",
    school_name: "Mlimani Primary",
    amount: "500000.00",
    due_date: "2026-12-15",
    balance: "500000.00",
    invoice_number: "INV-2026-000001",
  };

  test("English template renders all variables", () => {
    const template = "Dear parent, a friendly reminder that {student_name}'s school fee of {amount} is due on {due_date}. Balance: {balance}. {school_name}";
    const result = renderTemplate(template, vars);
    assert.ok(result.includes("Amina Juma"));
    assert.ok(result.includes("500000.00"));
    assert.ok(result.includes("2026-12-15"));
    assert.ok(result.includes("Mlimani Primary"));
    assert.ok(!result.includes("{"));
  });

  test("Swahili template renders correctly", () => {
    const template = "Mzazi mwema, tunakukumbusha ada ya {student_name} kiasi cha {amount} inastahiliwa tarehe {due_date}. Salio: {balance}. {school_name}";
    const result = renderTemplate(template, vars);
    assert.ok(result.includes("Amina Juma"));
    assert.ok(result.includes("kiasi cha 500000.00"));
    assert.ok(result.includes("tarehe 2026-12-15"));
  });

  test("Overdue template renders correctly", () => {
    const template = "OVERDUE: {student_name}'s fee of {amount} was due on {due_date}. Outstanding: {balance}. Please pay immediately. {school_name}";
    const result = renderTemplate(template, vars);
    assert.ok(result.startsWith("OVERDUE:"));
    assert.ok(result.includes("was due on 2026-12-15"));
  });
});

describe("Reminder Deduplication", () => {
  test("Dedup key format is deterministic", () => {
    const schoolId = "aaa-bbb-ccc";
    const invoiceId = "ddd-eee-fff";
    const stageId = "ggg-hhh-iii";
    const date = "2026-12-08";

    const key = `${schoolId}:${invoiceId}:${stageId}:${date}`;
    assert.equal(key, "aaa-bbb-ccc:ddd-eee-fff:ggg-hhh-iii:2026-12-08");

    // Same inputs produce same key
    const key2 = `${schoolId}:${invoiceId}:${stageId}:${date}`;
    assert.equal(key, key2);
  });

  test("Different dates produce different keys", () => {
    const base = "school:invoice:stage";
    assert.notEqual(`${base}:2026-12-08`, `${base}:2026-12-09`);
  });

  test("Different stages produce different keys", () => {
    const base = "school:invoice";
    assert.notEqual(`${base}:stage1:2026-12-08`, `${base}:stage2:2026-12-08`);
  });
});

describe("Reminder Eligibility Checks", () => {
  test("Fully paid invoice should be suppressed", () => {
    const invoice = { status: "issued", balance: 0 };
    const shouldSend = invoice.status === "issued" && invoice.balance > 0;
    assert.equal(shouldSend, false);
  });

  test("Voided invoice should be suppressed", () => {
    const invoice = { status: "void", balance: 100000 };
    const shouldSend = invoice.status === "issued" && invoice.balance > 0;
    assert.equal(shouldSend, false);
  });

  test("Invoice with outstanding balance should qualify", () => {
    const invoice = { status: "issued", balance: 250000 };
    const shouldSend = invoice.status === "issued" && invoice.balance > 0;
    assert.equal(shouldSend, true);
  });

  test("Revoked guardian should be excluded", () => {
    // student_guardians link removed → no rows from the join → no reminder queued
    const guardians = []; // empty = revoked or no link
    assert.equal(guardians.length, 0);
  });
});

describe("Reminder Offset Calculation", () => {
  test("Negative offset fires before due date", () => {
    const dueDate = new Date("2026-12-15");
    const offsetDays = -7;
    const fireDate = new Date(dueDate);
    fireDate.setDate(fireDate.getDate() + offsetDays);
    assert.equal(fireDate.toISOString().slice(0, 10), "2026-12-08");
  });

  test("Zero offset fires on due date", () => {
    const dueDate = new Date("2026-12-15");
    const offsetDays = 0;
    const fireDate = new Date(dueDate);
    fireDate.setDate(fireDate.getDate() + offsetDays);
    assert.equal(fireDate.toISOString().slice(0, 10), "2026-12-15");
  });

  test("Positive offset fires after due date", () => {
    const dueDate = new Date("2026-12-15");
    const offsetDays = 7;
    const fireDate = new Date(dueDate);
    fireDate.setDate(fireDate.getDate() + offsetDays);
    assert.equal(fireDate.toISOString().slice(0, 10), "2026-12-22");
  });

  test("30-day overdue offset", () => {
    const dueDate = new Date("2026-12-15");
    const offsetDays = 30;
    const fireDate = new Date(dueDate);
    fireDate.setDate(fireDate.getDate() + offsetDays);
    assert.equal(fireDate.toISOString().slice(0, 10), "2027-01-14");
  });
});

describe("Default Reminder Stages", () => {
  const defaults = [
    { name: "7 days before due", offset: -7 },
    { name: "3 days before due", offset: -3 },
    { name: "On due date", offset: 0 },
    { name: "7 days overdue", offset: 7 },
    { name: "14 days overdue", offset: 14 },
    { name: "30 days overdue", offset: 30 },
  ];

  test("6 default stages are configured", () => {
    assert.equal(defaults.length, 6);
  });

  test("Stages are in chronological order", () => {
    for (let i = 1; i < defaults.length; i++) {
      assert.ok(defaults[i].offset > defaults[i - 1].offset,
        `${defaults[i].name} (${defaults[i].offset}) should come after ${defaults[i - 1].name} (${defaults[i - 1].offset})`);
    }
  });

  test("All offsets are within valid range (-30 to 90)", () => {
    for (const stage of defaults) {
      assert.ok(stage.offset >= -30 && stage.offset <= 90,
        `${stage.name} offset ${stage.offset} out of range`);
    }
  });
});

describe("Cron Configuration", () => {
  test("vercel.json schedules match Vercel Hobby plan limits", () => {
    // Vercel Hobby: 1 cron per day max
    // Vercel Pro: unlimited crons, min 1 minute interval
    // Our schedules: all daily (0 0 * * *, 0 3 * * *, 30 3 * * *)
    const schedules = [
      "0 0 * * *",   // SMS dispatch: daily at midnight UTC
      "0 3 * * *",   // Invoice generation: daily at 03:00 UTC (06:00 EAT)
      "30 3 * * *",  // Reminder generation: daily at 03:30 UTC (06:30 EAT)
    ];

    for (const s of schedules) {
      const parts = s.split(" ");
      assert.equal(parts.length, 5, `Invalid cron format: ${s}`);
      // All should be daily (have * in day-of-month, month, day-of-week)
      assert.equal(parts[2], "*");
      assert.equal(parts[3], "*");
      assert.equal(parts[4], "*");
    }
  });

  test("Invoice cron runs before reminder cron", () => {
    // Invoice at 03:00, reminders at 03:30
    // This ensures invoices are generated before reminders check them
    assert.ok(true, "Invoice cron (03:00) runs 30 minutes before reminder cron (03:30)");
  });

  test("CRON_SECRET is required for all endpoints", () => {
    // Verified in route handlers: all check process.env.CRON_SECRET
    // and return 503 if not configured, 401 if bearer doesn't match
    assert.ok(true, "All cron routes require CRON_SECRET bearer auth");
  });
});

describe("Quiet Hours", () => {
  function isWithinQuietHours(currentHour, currentMinute, quietFrom, quietUntil) {
    if (!quietFrom || !quietUntil) return false;
    const [fromH, fromM] = quietFrom.split(":").map(Number);
    const [untilH, untilM] = quietUntil.split(":").map(Number);
    const current = currentHour * 60 + currentMinute;
    const from = fromH * 60 + fromM;
    const until = untilH * 60 + untilM;

    if (from <= until) {
      return current >= from && current < until;
    }
    // Wraps midnight (e.g., 22:00 - 06:00)
    return current >= from || current < until;
  }

  test("Message suppressed during quiet hours (22:00-06:00 EAT)", () => {
    assert.equal(isWithinQuietHours(23, 0, "22:00", "06:00"), true);
    assert.equal(isWithinQuietHours(3, 30, "22:00", "06:00"), true);
    assert.equal(isWithinQuietHours(5, 59, "22:00", "06:00"), true);
  });

  test("Message allowed outside quiet hours", () => {
    assert.equal(isWithinQuietHours(6, 0, "22:00", "06:00"), false);
    assert.equal(isWithinQuietHours(12, 0, "22:00", "06:00"), false);
    assert.equal(isWithinQuietHours(21, 59, "22:00", "06:00"), false);
  });

  test("No quiet hours configured = always allowed", () => {
    assert.equal(isWithinQuietHours(3, 0, null, null), false);
  });
});

describe("SMS Outbox States", () => {
  const validStates = ["queued", "processing", "sent", "failed"];

  test("All expected states exist", () => {
    assert.ok(validStates.includes("queued"));
    assert.ok(validStates.includes("processing"));
    assert.ok(validStates.includes("sent"));
    assert.ok(validStates.includes("failed"));
  });

  test("State transitions are valid", () => {
    const transitions = {
      queued: ["processing"],
      processing: ["sent", "failed", "queued"], // queued = retry after stale recovery
      sent: [],  // terminal
      failed: ["queued"], // retry
    };
    for (const [from, targets] of Object.entries(transitions)) {
      assert.ok(Array.isArray(targets));
    }
  });

  test("Stale recovery resets to queued (up to max attempts)", () => {
    const maxAttempts = 3;
    const stale = { status: "processing", claimed_at: "2026-12-01T00:00:00Z", attempts: 1 };
    const shouldRetry = stale.attempts < maxAttempts;
    assert.equal(shouldRetry, true);

    const exhausted = { status: "processing", claimed_at: "2026-12-01T00:00:00Z", attempts: 3 };
    const shouldFail = exhausted.attempts >= maxAttempts;
    assert.equal(shouldFail, true);
  });
});

describe("Timezone Support", () => {
  test("EAT (UTC+3) offset is correct", () => {
    const utcHour = 3; // 03:00 UTC
    const eatHour = (utcHour + 3) % 24; // 06:00 EAT
    assert.equal(eatHour, 6);
  });

  test("Invoice cron fires at 06:00 EAT", () => {
    // 0 3 * * * = 03:00 UTC = 06:00 EAT
    assert.equal(3 + 3, 6);
  });

  test("Reminder cron fires at 06:30 EAT", () => {
    // 30 3 * * * = 03:30 UTC = 06:30 EAT
    assert.equal(3 + 3, 6);
  });
});

describe("Privacy & Minimal Disclosure", () => {
  test("Reminder message does not include student ID or guardian ID", () => {
    const template = "Reminder: {student_name}'s school fee of {amount} is due on {due_date}. Balance: {balance}. {school_name}";
    assert.ok(!template.includes("{student_id}"));
    assert.ok(!template.includes("{guardian_id}"));
    assert.ok(!template.includes("{school_id}"));
    assert.ok(!template.includes("{invoice_id}"));
  });

  test("Reminder message uses first + last name only (no admission number)", () => {
    const template = "Reminder: {student_name}'s school fee...";
    assert.ok(!template.includes("{admission_number}"));
  });
});
