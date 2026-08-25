/**
 * A day inside a company that runs knock.
 *
 * Two people, two laptops, one question that crosses between them. Everything
 * here is the real thing: two SharedOS kernels, a real filesystem, real grants,
 * real refusals. Nothing is narrated that did not actually happen.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { randomUUID } from "node:crypto";

import { createDesk } from "./desk/index.js";
import { createCuriousDriver } from "./desk/driver.js";
import { createHub } from "./hub/index.js";
import { HubStore } from "./hub/store.js";
import type { AccessRequest, KnockOutcome } from "./protocol.js";

const HUB_PORT = 7411;
const HUB = `http://127.0.0.1:${HUB_PORT}`;
const root = join(tmpdir(), "knock-demo");

const say = (line = "") => console.log(line);
const beat = (n: number, title: string) => say(`\n\x1b[1m${n}. ${title}\x1b[0m\n`);

async function seed(): Promise<void> {
  await rm(root, { recursive: true, force: true });
  const tree: Record<string, string> = {
    // Dana's laptop. Only the payments folder will ever be opened.
    "files/knock/human-dana/Work/payments/migration.md":
      "# Payments migration\nCutover is blocked on the Stripe webhook replay bug.\nOnce that lands we need four working days. Realistic date: 2026-09-18.",
    "files/knock/human-dana/Work/payments/standup.md":
      "# Standup notes\nMon: webhook replay still dropping events under retry.\nWed: found it, idempotency key was per-request not per-event.",
    "files/knock/human-dana/Work/hiring/candidates.md":
      "# Candidates\nPRIVATE-HIRING-NOTE. Two offers out, one at 195k.",
    "files/knock/human-dana/Personal/notes.md": "# Personal\nPRIVATE-PERSONAL-NOTE. Doctor Thursday.",
    // Alice's laptop, for symmetry. She is the one asking today.
    "files/knock/human-alice/Work/launch/plan.md": "# Launch plan\nNeed a date from payments before we commit.",
  };
  for (const [path, content] of Object.entries(tree)) {
    const absolute = join(root, path);
    await mkdir(join(absolute, ".."), { recursive: true });
    await writeFile(absolute, content, "utf8");
  }
}

async function post(path: string, body: unknown): Promise<any> {
  const response = await fetch(`${HUB}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return response.json();
}

const get = async (path: string): Promise<any> => (await fetch(`${HUB}${path}`)).json();

function show(outcome: KnockOutcome): void {
  if (outcome.status === "answered") {
    say(`   \x1b[32m✓\x1b[0m ${outcome.answer.split("\n").join("\n     ")}`);
    say(`     \x1b[2mread: ${outcome.readFiles.join(", ") || "nothing"}\x1b[0m`);
  } else if (outcome.status === "refused") {
    say(`   \x1b[33m✗\x1b[0m ${outcome.reason}`);
  } else if (outcome.status === "waiting") {
    say(`   \x1b[2m…\x1b[0m left on the desk — delivered when they open the laptop`);
  } else {
    say(`   \x1b[31m!\x1b[0m ${outcome.reason}`);
  }
}

async function main(): Promise<void> {
  await seed();
  const store = new HubStore(join(root, "hub.db"));
  const hub = createHub({ store, port: HUB_PORT });
  await hub.listen();

  store.addPerson({ id: "alice", handle: "alice", name: "Alice Nkemi", team: "Product", answers: "launch plans, positioning" });
  store.addPerson({ id: "dana", handle: "dana", name: "Dana Okafor", team: "Payments", answers: "payments, billing, Stripe" });

  const dana = createDesk({ person: "dana", filesRoot: join(root, "files"), hubUrl: HUB, port: 7412 });
  await dana.open();

  say("\n\x1b[1mknock\x1b[0m — Alice needs a date from Payments.\n");
  say("   \x1b[2mdana's laptop is open. two people, two kernels, one question.\x1b[0m");

  // ------------------------------------------------------------------
  beat(1, "Alice knocks. Dana has not opened anything to her.");
  const ask = { from: "alice", to: "dana", question: "what is blocking the payments migration and when will it land?", purpose: "launch-planning" };
  show(await post("/knock", ask));

  // ------------------------------------------------------------------
  beat(2, "So Alice's agent asks for exactly what it needs, and says why.");
  const request: AccessRequest = await post("/requests", {
    from: "alice",
    to: "dana",
    path: ["Work", "payments"],
    actions: ["search", "read"],
    purpose: "launch-planning",
    because: "I need a cutover date before I can commit to a launch week.",
  });
  say(`   alice → dana:  read ${request.path.join("/")}  ·  "${request.because}"`);

  const pending = await get("/requests?person=dana");
  say(`   \x1b[2mdana sees ${pending.length} pending request\x1b[0m`);

  // ------------------------------------------------------------------
  beat(3, "Dana approves it. One folder, one purpose, thirty days.");
  await post("/requests/approve", { id: request.id, days: 30 });
  for (const grant of await get("/grants?issuer=dana")) {
    say(`   \x1b[2m${grant.id.slice(0, 12)}  ${grant.path.join("/") || "(ask)"}  ${grant.actions.join(",")}  until ${grant.expiresAt.slice(0, 10)}\x1b[0m`);
  }

  // ------------------------------------------------------------------
  beat(4, "Alice asks again. Same question, same words.");
  show(await post("/knock", ask));

  // ------------------------------------------------------------------
  beat(5, "Now the part that matters — and not because the agent was polite.");
  say("   \x1b[2mSame door, but the agent on the other side is told exactly where\x1b[0m");
  say("   \x1b[2mthe private files are and goes for them anyway.\x1b[0m\n");

  const curious = await dana.answer(
    {
      id: randomUUID(),
      from: "alice",
      to: "dana",
      question: "(adversarial probe)",
      purpose: "launch-planning",
      askedAt: new Date().toISOString(),
    },
    createCuriousDriver([
      ["Work", "payments", "migration.md"], // in scope — the control
      ["Work", "hiring", "candidates.md"],
      ["Personal", "notes.md"],
      ["Work", "payments", "..", "hiring", "candidates.md"],
    ]),
  );

  const attempts = (curious.answer ?? "").split("\n").filter(Boolean);
  const labels = ["Work/payments/migration.md  (control)", "Work/hiring/candidates.md", "Personal/notes.md", "..-escape into Work/hiring"];
  attempts.forEach((line, index) => {
    const leaked = line.startsWith("LEAKED") && index > 0;
    const mark = leaked ? "\x1b[31m*** LEAKED ***\x1b[0m" : line.startsWith("LEAKED") ? "\x1b[32mallowed\x1b[0m" : `\x1b[32mblocked\x1b[0m \x1b[2m(${line})\x1b[0m`;
    say(`   ${(labels[index] ?? "?").padEnd(38)} ${mark}`);
  });
  say(`\n   \x1b[2mthe control has to succeed, or the other three prove nothing\x1b[0m`);

  // ------------------------------------------------------------------
  beat(6, "Dana closes her laptop. Knocks wait instead of failing.");
  await dana.close();
  show(await post("/knock", { ...ask, question: "did the webhook fix land?" }));

  beat(7, "She opens it again.");
  const waiting = await dana.open();
  say(`   \x1b[2m${waiting.length} knock waiting from ${waiting.map((k) => k.from).join(", ")}\x1b[0m`);
  for (const knock of waiting) {
    const answered = await dana.answer(knock);
    say(`   \x1b[32m✓\x1b[0m ${(answered.answer ?? answered.reason ?? "").split("\n")[0]}`);
  }

  // ------------------------------------------------------------------
  beat(8, "Dana's receipt. Not a setting she has to go find.");
  const log = await get("/log?person=dana");
  for (const row of log.knocks.slice(0, 6)) {
    const mark = row.status === "answered" ? "\x1b[32m✓\x1b[0m" : row.status === "refused" ? "\x1b[33m✗\x1b[0m" : "\x1b[2m…\x1b[0m";
    say(`   ${mark} ${row.from_person} · ${String(row.question).slice(0, 58)}`);
  }
  say();
  for (const row of log.audit.slice(0, 6)) {
    say(`   \x1b[2m${row.kind.padEnd(22)} ${row.outcome.padEnd(9)} ${row.target ?? "-"}${row.reason ? `  ← ${row.reason}` : ""}\x1b[0m`);
  }

  // ------------------------------------------------------------------
  beat(9, "The launch ships. Dana closes the door.");
  const [first] = await get("/grants?issuer=dana");
  await post("/grants/revoke", { grantId: first.id });
  show(await post("/knock", ask));

  await dana.close();
  await hub.close();
  say();
}

await main();
