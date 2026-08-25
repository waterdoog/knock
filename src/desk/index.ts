/**
 * A desk. One per laptop.
 *
 * It holds one person's real files and answers knocks about them. It runs its
 * own SharedOS kernel and re-authorizes every read locally: the hub decides who
 * may knock, but nothing the hub says can widen what a turn reaches, because
 * the desk resolves grants from its own mirror rather than from the request.
 */
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

import {
  CapabilityAuthorizer,
  SharedOSExecutor,
  SharedOSKernel,
  StandardRuntime,
  registerStandardOsTools,
  type AccessContext,
  type AgentTurnDriver,
  type CapabilityGrant,
  type ToolResult,
} from "@aicoo/sharedos";

import type { DeskAnswer, KnockRequest, PersonId } from "../protocol.js";
import { FilesystemResourceProvider } from "./files.js";
import { createDeskDriver } from "./driver.js";

const WORLD = "knock";

export interface DeskOptions {
  readonly person: PersonId;
  readonly filesRoot: string;
  readonly hubUrl: string;
  readonly port: number;
}

export function createDesk(options: DeskOptions) {
  const me = { kind: "human", userId: options.person } as const;
  const files = new FilesystemResourceProvider({ root: options.filesRoot });

  // No usage store and no chain resolver on purpose: this desk issues neither
  // bounded nor derived grants, and the kernel fails those closed rather than
  // guessing. Anything needing them belongs at the hub.
  //
  // The audit does go home. Two kernels means two trails, and the half that
  // matters to the owner -- which files were actually opened -- only exists
  // here. `traceId` is the knock id on both sides, so they join.
  const kernel = new SharedOSKernel({
    authorizer: new CapabilityAuthorizer(),
    audit: {
      record: async (event) => {
        await fetch(`${options.hubUrl}/desk/audit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ owner: options.person, event }),
        }).catch(() => undefined);
      },
    },
    onAuditError: (error) => console.error("[desk] audit write failed", error),
  });
  kernel.registerResourceProvider(files);
  registerStandardOsTools(kernel, { files });

  /** The desk's own view of what its owner has opened. Refreshed, never trusted from the wire. */
  let mirror: CapabilityGrant[] = [];

  async function refreshMirror(): Promise<void> {
    const response = await fetch(`${options.hubUrl}/grants/raw?issuer=${options.person}`);
    mirror = response.ok ? ((await response.json()) as CapabilityGrant[]) : [];
  }

  async function answer(knock: KnockRequest, override?: AgentTurnDriver): Promise<DeskAnswer> {
    await refreshMirror();

    const askerAgent = { kind: "agent", agentId: `${knock.from}-agent` } as const;
    // Every grant this asker holds from us, not just the file ones: the
    // executor admits the turn itself, so the desk re-decides admission rather
    // than inheriting the hub's answer.
    const grants = mirror.filter(
      (grant) => grant.subject.kind === "agent" && grant.subject.agentId === askerAgent.agentId,
    );

    const context: AccessContext = {
      namespaceId: WORLD,
      actor: askerAgent,
      authority: me,
      owner: me,
      purpose: knock.purpose,
      traceId: knock.id,
      enabledToolNamespaces: ["files"],
      grants,
      now: new Date().toISOString(),
    };

    const visible = await kernel.listTools(context);
    if (visible.length === 0) {
      return {
        knockId: knock.id,
        status: "refused",
        reason: `nothing here is open to ${knock.from} for "${knock.purpose}"`,
      };
    }

    const read: string[] = [];
    const runtime = new StandardRuntime(
      override ??
        createDeskDriver({
        question: knock.question,
          onToolResult: (result: ToolResult) => {
            if (result.status !== "succeeded") return;
            const output = result.output as { path?: string[]; hits?: Array<{ path?: string[] }> };
            for (const path of [output.path, ...(output.hits ?? []).map((hit) => hit.path)]) {
              if (Array.isArray(path) && path.length > 0) read.push(path.join("/"));
            }
          },
        }),
    );

    const result = await new SharedOSExecutor(kernel, runtime, {
      defaultMaxSteps: 10,
      defaultMaxToolCalls: 10,
      defaultTimeoutMs: 40_000,
    }).execute({
      version: "1",
      executionId: randomUUID(),
      agent: { kind: "agent", agentId: `${options.person}-agent` },
      context,
      message: {
        version: "1",
        id: knock.id,
        sender: askerAgent,
        receiver: { kind: "agent", agentId: `${options.person}-agent` },
        intent: "answer-question",
        purpose: knock.purpose,
        payload: { question: knock.question },
        traceId: knock.id,
        createdAt: knock.askedAt,
      },
      tools: [...visible],
    });

    if (result.status !== "succeeded") {
      return {
        knockId: knock.id,
        status: result.status === "denied" ? "refused" : "failed",
        reason: result.status === "cancelled" ? "the desk ran out of time" : result.error?.code,
      };
    }

    const output = result.output as { answer?: string; attempts?: string[] };
    return {
      knockId: knock.id,
      status: "answered",
      answer: output.answer ?? (output.attempts ?? []).join("\n") ?? "(no answer)",
      readFiles: [...new Set(read)],
    };
  }

  const server = createServer(async (incoming, response) => {
    if (incoming.method !== "POST" || incoming.url !== "/answer") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { knock: KnockRequest };
    const result = await answer(body.knock).catch((error: unknown) => ({
      knockId: body.knock.id,
      status: "failed" as const,
      reason: error instanceof Error ? error.message : String(error),
    }));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(result));
  });

  return {
    /** Opening the laptop. Anything that arrived while it was shut is delivered now. */
    async open(): Promise<KnockRequest[]> {
      await new Promise<void>((resolve) => server.listen(options.port, resolve));
      const response = await fetch(`${options.hubUrl}/desk/check-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ person: options.person, endpoint: `http://127.0.0.1:${options.port}` }),
      });
      const { queued } = (await response.json()) as { queued: KnockRequest[] };
      return queued;
    },

    /** Closing the laptop. Knocks queue at the hub rather than failing. */
    async close(): Promise<void> {
      await fetch(`${options.hubUrl}/desk/check-out`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ person: options.person }),
      }).catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },

    answer,
  };
}
