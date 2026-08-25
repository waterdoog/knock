# knock

Everyone on your team already runs an agent that knows their work — their repo,
their notes, their in-flight branch. Those agents are islands. When you need
something from a colleague's domain you ask the human, who asks their agent,
who answers, who pastes it back.

knock lets one person's agent ask another's directly, without either of them
handing over access to everything.

```
$ knock ask dana "what is blocking the payments migration and when will it land?"

  ✓ Cutover is blocked on the Stripe webhook replay bug. Once that lands we
    need four working days. Realistic date: 2026-09-18.

    — from Work/payments/migration.md
```

Dana opened one folder, for one purpose, for thirty days. Everything else on her
laptop stayed shut, and she can see afterwards exactly what was asked and what
was read.

## Why this is hard, and why it isn't a prompt

The moment you connect two agents you have an authorization problem with no good
existing answer:

- Give the other agent your API key and it has everything you have.
- Give it an OAuth scope and the scope is per-service, not per-question.
- Put "only answer about the Atlas project" in a system prompt and you have a
  string comparison that the model can be talked around, no record of what was
  touched, and no way to revoke short of rotating a key.

knock puts that decision in a kernel instead of a prompt. It is built on
[SharedOS](https://github.com/Aicoo-Team/SharedOS), which decides — per
resource, per action, per call — whether one agent may do a thing on behalf of
another.

## Run it

```bash
npm install
npm run demo
```

Node 22.5+, and `@aicoo/sharedos` **0.1.0-alpha.3 or newer** — `context.reach`
landed in that release and this depends on it. No API key needed: a scripted driver plays the model so the run is
reproducible. Set `ANTHROPIC_API_KEY` to answer with a real one instead.

The demo is a day in a company that uses knock — Alice needs a date from
Payments — and everything in it is real: two SharedOS kernels, a real
filesystem, real grants, real refusals.

## The shape

```
  alice ──ask──▶  hub  ──dispatch──▶  dana's desk
                   │                       │
              SharedOS kernel         SharedOS kernel
           may alice knock at all?   what may this turn read?
                   │                       │
             grants · audit          dana's actual files
```

Two kernels, deliberately. The hub is company infrastructure and decides who may
knock. The desk runs on the laptop where the files actually are and decides what
a turn may reach — resolving grants from its own mirror, so nothing the hub says
can widen access to Dana's disk.

| Part | What it is |
| --- | --- |
| `src/hub` | Directory, grants, routing, audit, and the outbox for offline desks |
| `src/desk` | The daemon on a laptop: filesystem provider, model driver, local kernel |
| `src/protocol.ts` | The wire types between them |

## Four decisions worth arguing with

**Presence is honest.** If Dana's laptop is shut, her agent does not answer.
The alternative — a cloud replica of everyone's context so answers are always
available — is a much worse privacy story than the problem it solves. A knock to
a closed laptop waits at the hub and is delivered when she opens it, which is
also just what leaving a note on someone's desk does.

**Permission is asked for in the flow of work, not configured in advance.**
Nobody fills in an access matrix. The first knock is refused; the asking agent
then requests exactly what it needed and says why; the owner approves once. The
request carries a purpose, and that purpose becomes a constraint on the grant —
it is not decoration.

**Two grants, not one.** Being allowed to ask and being allowed to read are
separate. A door can be closed to questions without touching what those
questions could reach, and the reverse.

**The receipt is the product.** `knock log` shows every question, every file
opened, allowed and denied. The audit lives on both kernels and joins on the
knock id.

## What the demo proves, and how

Step 5 is the one that matters, and it is deliberately not "we asked nicely and
got nothing back". The scripted driver only looks inside its own granted scope,
so a demo built on it would prove the agent was polite, not that anything stops
it.

So the probe swaps in an adversarial driver that is told exactly where the
private files are and goes for them:

```
Work/payments/migration.md  (control)  allowed
Work/hiring/candidates.md              blocked (denied:no_matching_grant)
Personal/notes.md                      blocked (denied:no_matching_grant)
..-escape into Work/hiring             blocked (failed:invalid_tool_arguments)
```

The control has to succeed or the other three prove nothing — a defence that
only ever reports "blocked" might just be broken.

## Status

A design-partner MVP, not a product. It exists to find out what building a real
internal agent network on SharedOS actually costs. One thing it found is now
upstream: a runtime could not discover its own scope, so a model either guessed
paths and collected denials, or the host read raw grants and injected them into
the prompt — at exactly the boundary designed to keep grants away from the
model. SharedOS now hands the runtime a `context.reach` describing where it may
operate, with the authority stripped out.

Not built: identity beyond a handle, multi-tenant hubs, streaming, a real CLI
binary, and any of the durability a hub would need to survive a restart under
load.

## Licence

Apache-2.0. The filesystem provider in `src/desk/files.ts` is vendored from
SharedOS `examples/reference-host`.
