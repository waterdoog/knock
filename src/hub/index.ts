/**
 * The hub. Company infrastructure: directory, grants, routing, audit.
 *
 * It answers exactly one authorization question — may this person's agent run
 * that person's agent at all — and then gets out of the way. What the resulting
 * turn may *read* is decided on the target's own laptop, because that is where
 * the files are and the hub should not be able to authorize its way into them.
 */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

import {
  CapabilityAuthorizer,
  SharedOSKernel,
  agentExecutionCapability,
  type AccessContext,
  type CapabilityGrant,
} from "@aicoo/sharedos";

import type { AccessRequest, DeskAnswer, KnockOutcome, KnockRequest, PersonId } from "../protocol.js";
import { HubStore, WORLD } from "./store.js";

const KNOCK_TIMEOUT_MS = 45_000;

export interface HubOptions {
  readonly store: HubStore;
  readonly port: number;
}

const human = (id: PersonId) => ({ kind: "human", userId: id }) as const;
const agentOf = (id: PersonId) => ({ kind: "agent", agentId: `${id}-agent` }) as const;

export function createHub(options: HubOptions) {
  const { store } = options;

  const kernel = new SharedOSKernel({
    authorizer: new CapabilityAuthorizer({
      usageStore: store,
      grantVerifier: { verify: (grant) => store.verify(grant) },
      chainResolver: { get: (namespaceId, grantId) => store.chainGet(namespaceId, grantId) },
    }),
    audit: store,
  });

  /**
   * The asker's context. `authority` is the person whose grants are being
   * exercised — the one being knocked on — not the one doing the knocking.
   */
  function askerContext(from: PersonId, to: PersonId, purpose: string): AccessContext {
    return {
      namespaceId: WORLD,
      actor: agentOf(from),
      authority: human(to),
      owner: human(to),
      purpose,
      traceId: randomUUID(),
      enabledToolNamespaces: ["files"],
      grants: store.grantsFor(`${from}-agent`).filter((grant) => issuedBy(grant, to)),
      now: new Date().toISOString(),
    };
  }

  async function knock(request: KnockRequest): Promise<KnockOutcome> {
    const context = askerContext(request.from, request.to, request.purpose);

    const admitted = await kernel.admitTurn(context, agentOf(request.to), {
      signal: AbortSignal.timeout(5_000),
    });
    if (!admitted.allowed) {
      store.recordKnock(request, "refused");
      return {
        status: "refused",
        reason:
          admitted.reasonCode === "no_matching_grant"
            ? `${request.to} has not opened their door to you`
            : admitted.reasonCode,
      };
    }

    const endpoint = store.endpointFor(request.to);
    if (endpoint === undefined) {
      store.queue(request);
      store.recordKnock(request, "waiting");
      return { status: "waiting", deliverWhenBack: true };
    }

    // Everything this asker holds from this owner. The desk re-authorizes with
    // its own kernel — including re-admitting the turn — so sending only the
    // file grants would have it deny for want of the execution grant.
    const forwarded = context.grants;

    try {
      const response = await fetch(`${endpoint}/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(KNOCK_TIMEOUT_MS),
        body: JSON.stringify({ knock: request, grants: forwarded }),
      });
      const answer = (await response.json()) as DeskAnswer;

      if (answer.status === "answered") {
        store.recordKnock(request, "answered", answer.answer, answer.readFiles);
        return { status: "answered", answer: answer.answer ?? "", readFiles: answer.readFiles ?? [] };
      }
      store.recordKnock(request, answer.status);
      return answer.status === "refused"
        ? { status: "refused", reason: answer.reason ?? "refused at the desk" }
        : { status: "failed", reason: answer.reason ?? "the desk failed" };
    } catch (error) {
      store.recordKnock(request, "failed");
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return {
        status: "failed",
        reason: timedOut ? `${request.to}'s desk did not answer within 45s` : String(error),
      };
    }
  }

  function openDoor(input: {
    issuer: PersonId;
    to: PersonId;
    path: readonly string[];
    actions: readonly string[];
    purpose: string;
    days: number;
  }): CapabilityGrant[] {
    const expiresAt = new Date(Date.now() + input.days * 86_400_000).toISOString();
    const issuedAt = new Date().toISOString();
    const base = {
      namespaceId: WORLD,
      subject: agentOf(input.to),
      issuer: human(input.issuer),
      constraints: { purposes: [input.purpose], expiresAt },
      issuedAt,
    };

    // Two grants, deliberately. Being allowed to ask is not being allowed to
    // read, and a door that is open for questions can be closed without
    // touching what those questions may reach.
    const knockGrant: CapabilityGrant = {
      ...base,
      id: `knock-${randomUUID()}`,
      capabilities: [agentExecutionCapability(agentOf(input.issuer), human(input.issuer))],
    };
    const readGrant: CapabilityGrant = {
      ...base,
      id: `read-${randomUUID()}`,
      capabilities: [
        {
          resource: { namespace: "files", path: [...input.path], owner: human(input.issuer) },
          actions: [...input.actions],
          scope: "descendants",
        },
      ],
    };

    store.issue(knockGrant);
    store.issue(readGrant);
    return [knockGrant, readGrant];
  }

  const server = createServer(async (incoming, response) => {
    const url = new URL(incoming.url ?? "/", "http://hub");
    const body = await readJson(incoming);
    const reply = (status: number, payload: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(payload));
    };

    try {
      switch (`${incoming.method} ${url.pathname}`) {
        case "GET /who": {
          const reachable = new Set(store.reachable());
          return reply(
            200,
            store.people().map((person) => ({ ...person, reachable: reachable.has(person.id) })),
          );
        }

        case "POST /desk/check-in": {
          store.checkIn(body.person, body.endpoint);
          return reply(200, { queued: store.takeQueued(body.person) });
        }

        case "POST /desk/audit": {
          await store.record(body.event);
          return reply(200, { ok: true });
        }

        case "POST /desk/check-out": {
          store.checkOut(body.person);
          return reply(200, { ok: true });
        }

        case "POST /knock": {
          const request: KnockRequest = {
            id: randomUUID(),
            from: body.from,
            to: body.to,
            question: body.question,
            purpose: body.purpose,
            askedAt: new Date().toISOString(),
          };
          return reply(200, await knock(request));
        }

        case "POST /grants": {
          const grants = openDoor(body as Parameters<typeof openDoor>[0]);
          return reply(200, { granted: grants.map(({ id }) => id) });
        }

        case "GET /grants": {
          return reply(200, store.grantsIssuedBy(url.searchParams.get("issuer") ?? ""));
        }

        // A desk pulling its own owner's grants, so it authorizes from its own
        // mirror rather than from whatever arrives with a request.
        case "GET /grants/raw": {
          const issuer = url.searchParams.get("issuer") ?? "";
          return reply(200, store.grantsRawIssuedBy(issuer));
        }

        case "POST /grants/revoke": {
          return reply(200, { revoked: store.revoke(body.grantId) });
        }

        case "POST /requests": {
          const request: AccessRequest = {
            id: randomUUID(),
            from: body.from,
            to: body.to,
            path: body.path,
            actions: body.actions,
            purpose: body.purpose,
            because: body.because,
            requestedAt: new Date().toISOString(),
            state: "pending",
          };
          store.raise(request);
          return reply(200, request);
        }

        case "GET /requests": {
          return reply(200, store.pendingFor(url.searchParams.get("person") ?? ""));
        }

        case "POST /requests/approve": {
          const request = store.settleRequest(body.id, "approved");
          if (request === undefined) return reply(404, { error: "no such request" });
          openDoor({
            issuer: request.to,
            to: request.from,
            path: request.path,
            actions: request.actions,
            purpose: request.purpose,
            days: body.days ?? 30,
          });
          return reply(200, request);
        }

        case "GET /log": {
          const person = url.searchParams.get("person") ?? "";
          return reply(200, { knocks: store.knockLog(person), audit: store.auditFor(person) });
        }

        default:
          return reply(404, { error: "no such hub route" });
      }
    } catch (error) {
      reply(500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  return {
    listen: () => new Promise<void>((resolve) => server.listen(options.port, resolve)),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function issuedBy(grant: CapabilityGrant, person: PersonId): boolean {
  return grant.issuer.kind === "human" && grant.issuer.userId === person;
}

/** Request bodies are untrusted input; each route narrows what it uses. */
type Body = Record<string, any>;

async function readJson(incoming: NodeJS.ReadableStream): Promise<Body> {
  const chunks: Buffer[] = [];
  for await (const chunk of incoming) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Body;
  } catch {
    return {};
  }
}
