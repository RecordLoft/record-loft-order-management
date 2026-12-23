import { createHash } from "node:crypto";
import {
  WebhookFailureHandler,
  WebhookFailureStatus,
} from "../generated/prisma/client";
import { prisma } from "../app/db.server";
import type { GraphqlRequest } from "./product-description.server";
import { unauthenticated } from "../app/shopify.server";
import { handleOrdersCreate } from "./orders-create.handler.server";
import {
  handleOrdersCancelled,
  handleOrdersFulfilled,
  handleRefundsCreate,
} from "./orders-lifecycle.handler.server";
import { handleProductDescriptionSync } from "./product-description.handler.server";
import { log } from "./log.server";

export const WEBHOOK_ERROR_CODES = {
  NO_ADMIN_SESSION: "no_admin_session",
  UNEXPECTED: "unexpected_error",
  UNKNOWN_HANDLER: "unknown_handler",
} as const;

export type WebhookWorkInput = {
  shop: string;
  handler: WebhookFailureHandler;
  topic: string;
  resourceId: number | bigint;
  resourceGid?: string;
  webhookId?: string | null;
  payload: unknown;
};

const ERROR_MESSAGE_MAX_LENGTH = 2000;

/** Cloud Run timeout is 60s. 90s is timeout + buffer so a dead claim is stealable on the next Pub/Sub retry. */
export const PROCESSING_LEASE_MS = 90_000;

export function processingLeaseCutoff(now = Date.now()): Date {
  return new Date(now - PROCESSING_LEASE_MS);
}

export function isProcessingLeaseExpired(
  lastAttemptAt: Date | null | undefined,
  now = Date.now(),
): boolean {
  if (lastAttemptAt == null) return true;
  return lastAttemptAt.getTime() <= now - PROCESSING_LEASE_MS;
}

/** Shopify admin graphql may throw Response (not Error) via handleClientError. */
async function formatError(error: unknown): Promise<string> {
  if (error instanceof Error) return error.message;
  if (error instanceof Response) {
    let body = "";
    try {
      body = await error.text();
    } catch {
      body = "(could not read response body)";
    }
    const trimmed = body.trim();
    const summary =
      trimmed.length > 0
        ? trimmed.slice(0, ERROR_MESSAGE_MAX_LENGTH)
        : "(empty body)";
    const statusText = error.statusText ? ` ${error.statusText}` : "";
    return `HTTP ${error.status}${statusText}: ${summary}`;
  }
  return String(error);
}

function resourceIdBigInt(input: WebhookWorkInput): bigint {
  return BigInt(input.resourceId);
}

async function graphqlForShop(shop: string): Promise<GraphqlRequest | null> {
  try {
    const { admin } = await unauthenticated.admin(shop);
    return admin.graphql.bind(admin);
  } catch (error) {
    log.error({
      component: "webhook-queue",
      message: "no admin session",
      shop,
      error,
      detail: await formatError(error),
    });
    return null;
  }
}

const HANDLERS_NEEDING_GRAPHQL = new Set<WebhookFailureHandler>([
  WebhookFailureHandler.product_description_sync,
  WebhookFailureHandler.orders_create,
]);

async function runHandler(
  work: { shop: string; handler: WebhookFailureHandler; payload: unknown },
  graphql?: GraphqlRequest,
): Promise<
  | { type: "success"; outcome: "completed" | "skipped"; detail: string }
  | {
      type: "error";
      code: string;
      message: string;
      detail?: string;
      retry?: boolean;
    }
> {
  switch (work.handler) {
    case WebhookFailureHandler.product_description_sync:
      if (!graphql) {
        return {
          type: "error",
          code: WEBHOOK_ERROR_CODES.NO_ADMIN_SESSION,
          message: "No offline session for shop",
          retry: false,
        };
      }
      return mapHandlerResult(
        await handleProductDescriptionSync(
          work.shop,
          work.payload as { id: number },
          graphql,
        ),
      );
    case WebhookFailureHandler.orders_create:
      if (!graphql) {
        return {
          type: "error",
          code: WEBHOOK_ERROR_CODES.NO_ADMIN_SESSION,
          message: "No offline session for shop",
          retry: false,
        };
      }
      return mapHandlerResult(
        await handleOrdersCreate(work.shop, work.payload as never, graphql),
      );
    case WebhookFailureHandler.orders_cancelled:
      return mapHandlerResult(
        await handleOrdersCancelled(work.payload as Record<string, unknown>),
      );
    case WebhookFailureHandler.orders_fulfilled:
      return mapHandlerResult(
        await handleOrdersFulfilled(work.payload as Record<string, unknown>),
      );
    case WebhookFailureHandler.refunds_create:
      return mapHandlerResult(
        await handleRefundsCreate(work.payload as Record<string, unknown>),
      );
    case WebhookFailureHandler.ack_drop:
      return {
        type: "error",
        code: WEBHOOK_ERROR_CODES.UNKNOWN_HANDLER,
        message: "ack_drop is not a runnable handler",
        retry: false,
      };
    default:
      return {
        type: "error",
        code: WEBHOOK_ERROR_CODES.UNKNOWN_HANDLER,
        message: `Unknown handler: ${work.handler}`,
        retry: false,
      };
  }
}

function mapHandlerResult(
  result: Awaited<ReturnType<typeof handleProductDescriptionSync>>,
):
  | { type: "success"; outcome: "completed" | "skipped"; detail: string }
  | {
      type: "error";
      code: string;
      message: string;
      detail?: string;
      retry?: boolean;
    } {
  if (result.outcome === "completed") {
    return { type: "success", outcome: "completed", detail: result.detail };
  }
  if (result.outcome === "skipped") {
    return { type: "success", outcome: "skipped", detail: result.detail };
  }
  return {
    type: "error",
    code: result.code,
    message: result.message,
    detail: "error",
    retry: result.retry,
  };
}

async function clearWebhookFailure(input: WebhookWorkInput): Promise<void> {
  await prisma.webhookFailure.deleteMany({
    where: {
      shop: input.shop,
      handler: input.handler,
      resourceId: resourceIdBigInt(input),
    },
  });
}

async function upsertWebhookFailure(
  input: WebhookWorkInput,
  errorCode: string,
  errorMessage: string,
  options: {
    outcome?: string | null;
    attempts: number;
    status: WebhookFailureStatus;
    completedAt?: Date | null;
  },
) {
  const resourceId = resourceIdBigInt(input);

  return prisma.webhookFailure.upsert({
    where: {
      shop_handler_resourceId: {
        shop: input.shop,
        handler: input.handler,
        resourceId,
      },
    },
    create: {
      shop: input.shop,
      handler: input.handler,
      topic: input.topic,
      resourceId,
      resourceGid: input.resourceGid ?? null,
      webhookId: input.webhookId ?? null,
      payload: input.payload as object,
      status: options.status,
      outcome: options.outcome ?? null,
      errorCode,
      errorMessage,
      attempts: options.attempts,
      lastAttemptAt: new Date(),
      completedAt: options.completedAt ?? null,
    },
    update: {
      topic: input.topic,
      resourceGid: input.resourceGid ?? undefined,
      webhookId: input.webhookId ?? undefined,
      payload: input.payload as object,
      status: options.status,
      outcome: options.outcome ?? null,
      errorCode,
      errorMessage,
      attempts: options.attempts,
      lastAttemptAt: new Date(),
      completedAt: options.completedAt ?? null,
    },
  });
}

/** Persist when there is no offline session (admin can republish after install). */
export async function recordWebhookFailureNoSession(input: WebhookWorkInput) {
  return upsertWebhookFailure(
    input,
    WEBHOOK_ERROR_CODES.NO_ADMIN_SESSION,
    "No offline session for shop. Open the app once so a session is saved.",
    {
      status: WebhookFailureStatus.failed,
      attempts: 0,
      completedAt: new Date(),
    },
  );
}

function isPrismaErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === code
  );
}

function webhookWorkWriteData(input: WebhookWorkInput) {
  return {
    topic: input.topic,
    resourceGid: input.resourceGid ?? null,
    webhookId: input.webhookId ?? null,
    payload: input.payload as object,
    status: WebhookFailureStatus.pending,
    outcome: null as string | null,
    errorCode: null as string | null,
    errorMessage: null as string | null,
    attempts: 0,
    lastAttemptAt: null as Date | null,
    completedAt: null as Date | null,
  };
}

/** Tries to save the row before giving up to a Pub/Sub retry. */
const ENQUEUE_ATTEMPTS = 3;

/**
 * Persist work for Cloud Run coalesce / admin retry. Successes are deleted;
 * failures stay in this table.
 *
 * Another instance can finish the same resource and delete the row at any point
 * in here. Its handler may have read the product or order before this event, so
 * save the row again and let this delivery run too.
 */
export async function enqueueWebhookWork(input: WebhookWorkInput) {
  const resourceId = resourceIdBigInt(input);
  const unique = {
    shop: input.shop,
    handler: input.handler,
    resourceId,
  };
  const fields = webhookWorkWriteData(input);

  for (let attempt = 1; attempt <= ENQUEUE_ATTEMPTS; attempt += 1) {
    try {
      await prisma.webhookFailure.upsert({
        where: { shop_handler_resourceId: unique },
        create: {
          shop: input.shop,
          handler: input.handler,
          resourceId,
          ...fields,
        },
        update: {
          topic: fields.topic,
          resourceGid: fields.resourceGid ?? undefined,
          webhookId: fields.webhookId ?? undefined,
          payload: fields.payload,
        },
      });
    } catch (error) {
      // Concurrent webhooks for the same product race the unique key. The row
      // exists now, so the next upsert updates it.
      if (isPrismaErrorCode(error, "P2002") && attempt < ENQUEUE_ATTEMPTS) {
        continue;
      }
      throw error;
    }

    // A new Shopify event on a DLQ row gets a full retry cycle, same as Redrive.
    await prisma.webhookFailure.updateMany({
      where: {
        shop: unique.shop,
        handler: unique.handler,
        resourceId: unique.resourceId,
        status: WebhookFailureStatus.failed,
      },
      data: {
        status: WebhookFailureStatus.pending,
        attempts: 0,
        completedAt: null,
      },
    });

    const row = await prisma.webhookFailure.findUnique({
      where: { shop_handler_resourceId: unique },
    });
    if (row) return row;
  }

  throw new Error(
    `Webhook row was deleted by another instance ${ENQUEUE_ATTEMPTS} times while saving`,
  );
}

/** Never throw to the webhook HTTP handler — Shopify 500s retry and amplify load. */
export async function tryEnqueueWebhookWork(input: WebhookWorkInput) {
  try {
    return { row: await enqueueWebhookWork(input), error: null as string | null };
  } catch (error) {
    const message = await formatError(error);
    log.error({
      component: "webhook-queue",
      message: "enqueue failed",
      shop: input.shop,
      handler: input.handler,
      resourceId: input.resourceId,
      error,
      detail: message,
    });
    return { row: null, error: message };
  }
}

async function nextAttempt(input: WebhookWorkInput) {
  const row = await prisma.webhookFailure.findUnique({
    where: {
      shop_handler_resourceId: {
        shop: input.shop,
        handler: input.handler,
        resourceId: resourceIdBigInt(input),
      },
    },
    select: { attempts: true, maxAttempts: true },
  });
  const attempts = (row?.attempts ?? 0) + 1;
  const maxAttempts = row?.maxAttempts ?? 5;
  return { attempts, maxAttempts, retry: attempts < maxAttempts };
}

async function recordFailureFromWork(
  input: WebhookWorkInput,
  errorCode: string,
  errorMessage: string,
  outcome: string | null | undefined,
  attempts: number,
  maxAttempts: number,
  forceFailed = false,
) {
  const exhausted = forceFailed || attempts >= maxAttempts;
  await upsertWebhookFailure(input, errorCode, errorMessage, {
    outcome: outcome ?? null,
    attempts,
    status: exhausted
      ? WebhookFailureStatus.failed
      : WebhookFailureStatus.pending,
    completedAt: exhausted ? new Date() : null,
  });
}

export type ProcessWebhookWorkResult =
  | { status: "success"; outcome: "completed" | "skipped"; detail: string }
  | { status: "failure"; code: string; message: string; retry: boolean };

/** Run the handler immediately on Cloud Run. */
export async function processWebhookWork(
  input: WebhookWorkInput,
  graphql?: GraphqlRequest,
): Promise<ProcessWebhookWorkResult> {
  const needsGraphql = HANDLERS_NEEDING_GRAPHQL.has(input.handler);
  const runGraphql = needsGraphql
    ? (graphql ?? (await graphqlForShop(input.shop)))
    : graphql;

  if (needsGraphql && !runGraphql) {
    await recordWebhookFailureNoSession(input);
    return {
      status: "failure",
      code: WEBHOOK_ERROR_CODES.NO_ADMIN_SESSION,
      message: "No offline session for shop",
      retry: false,
    };
  }

  try {
    const result = await runHandler(input, runGraphql ?? undefined);
    if (result.type === "success") {
      await clearWebhookFailure(input);
      return {
        status: "success",
        outcome: result.outcome,
        detail: result.detail,
      };
    }

    const retryable = result.retry !== false;
    const { attempts, maxAttempts, retry } = await nextAttempt(input);
    const shouldRetry = retryable && retry;
    await recordFailureFromWork(
      input,
      result.code,
      result.message,
      result.detail,
      attempts,
      maxAttempts,
      !retryable,
    );
    return {
      status: "failure",
      code: result.code,
      message: result.message,
      retry: shouldRetry,
    };
  } catch (error) {
    const message = await formatError(error);
    const { attempts, maxAttempts, retry } = await nextAttempt(input);
    await recordFailureFromWork(
      input,
      WEBHOOK_ERROR_CODES.UNEXPECTED,
      message,
      null,
      attempts,
      maxAttempts,
    );
    return {
      status: "failure",
      code: WEBHOOK_ERROR_CODES.UNEXPECTED,
      message,
      retry,
    };
  }
}

/** Mark the coalesced row in-flight so a second Cloud Run instance waits. */
export async function claimWebhookWork(input: WebhookWorkInput): Promise<boolean> {
  const now = new Date();
  const staleBefore = processingLeaseCutoff(now.getTime());
  const result = await prisma.webhookFailure.updateMany({
    where: {
      shop: input.shop,
      handler: input.handler,
      resourceId: resourceIdBigInt(input),
      OR: [
        { status: { not: WebhookFailureStatus.processing } },
        { status: WebhookFailureStatus.processing, lastAttemptAt: null },
        {
          status: WebhookFailureStatus.processing,
          lastAttemptAt: { lte: staleBefore },
        },
      ],
    },
    data: {
      status: WebhookFailureStatus.processing,
      lastAttemptAt: now,
    },
  });
  return result.count > 0;
}

/** Drop a claim so Pub/Sub retry can run after SIGTERM / crash recovery. */
export async function releaseWebhookWork(input: WebhookWorkInput): Promise<boolean> {
  const result = await prisma.webhookFailure.updateMany({
    where: {
      shop: input.shop,
      handler: input.handler,
      resourceId: resourceIdBigInt(input),
      status: WebhookFailureStatus.processing,
    },
    data: {
      status: WebhookFailureStatus.pending,
    },
  });
  return result.count > 0;
}

function ackDropResourceId(input: {
  shop?: string;
  topic?: string;
  reason: string;
  webhookId?: string | null;
  messageId?: string | null;
}): bigint {
  const identity =
    input.webhookId?.trim() ||
    input.messageId?.trim() ||
    crypto.randomUUID();
  const digest = createHash("sha256")
    .update(
      `${input.shop ?? ""}|${input.topic ?? ""}|${input.reason}|${identity}`,
    )
    .digest();
  const n = digest.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return n === 0n ? 1n : n;
}

/** Persist a message the worker 200-acks so it does not vanish from the DLQ. */
export async function recordAckDrop(input: {
  shop?: string;
  topic?: string;
  resourceId?: number | bigint;
  reason: string;
  payload?: unknown;
  webhookId?: string | null;
  messageId?: string | null;
}) {
  return upsertWebhookFailure(
    {
      shop: input.shop || "_unknown",
      handler: WebhookFailureHandler.ack_drop,
      topic: input.topic || "unknown",
      resourceId: ackDropResourceId(input),
      webhookId: input.webhookId ?? null,
      payload: input.payload ?? { reason: input.reason },
    },
    "ack_drop",
    input.reason,
    {
      status: WebhookFailureStatus.failed,
      attempts: 0,
      completedAt: new Date(),
    },
  );
}

export async function listWebhookFailures(
  shop: string,
  options?: {
    status?: WebhookFailureStatus;
    statuses?: WebhookFailureStatus[];
    handler?: WebhookFailureHandler;
    limit?: number;
  },
) {
  const statuses = options?.statuses ?? (options?.status ? [options.status] : undefined);
  return prisma.webhookFailure.findMany({
    where: {
      shop,
      ...(statuses ? { status: { in: statuses } } : {}),
      ...(options?.handler ? { handler: options.handler } : {}),
    },
    orderBy: { updatedAt: "desc" },
    take: options?.limit ?? 100,
  });
}
