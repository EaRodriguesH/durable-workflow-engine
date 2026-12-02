import { z } from "zod";

import { defineWorkflow } from "../engine.js";
import { NonRetryableError } from "../errors.js";

export const OrderItemSchema = z
  .object({
    sku: z.string().min(1).max(64),
    quantity: z.number().int().positive().max(10_000),
    unitPriceCents: z.number().int().positive().max(100_000_000),
  })
  .strict();

export const OrderFulfillmentInputSchema = z
  .object({
    orderId: z.string().min(1).max(64),
    customerId: z.string().min(1).max(64),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .default("BRL"),
    items: z.array(OrderItemSchema).min(1).max(100),
    simulatePaymentTransientFailures: z.number().int().min(0).max(5).default(0),
    simulateDispatchFailure: z.boolean().default(false),
  })
  .strict();

export type OrderFulfillmentInput = z.infer<typeof OrderFulfillmentInputSchema>;

const ReservationOutputSchema = z.object({
  reservationId: z.string(),
  itemCount: z.number().int().positive(),
});

const FraudOutputSchema = z.object({
  riskScore: z.number().min(0).max(100),
  approved: z.boolean(),
});

const PaymentOutputSchema = z.object({
  paymentId: z.string(),
  chargedCents: z.number().int().positive(),
  currency: z.string(),
});

export interface OrderFulfillmentOutput {
  readonly orderId: string;
  readonly reservationId: string;
  readonly paymentId: string;
  readonly shipmentId: string;
  readonly totalCents: number;
  readonly currency: string;
  readonly highValueReviewed: boolean;
}

export interface OrderFulfillmentHooks {
  readonly onCompensate?: (stepName: string, detail: string) => void;
}

export function createOrderFulfillmentWorkflow(hooks: OrderFulfillmentHooks = {}) {
  return defineWorkflow({
    name: "order-fulfillment",
    version: "1.0.0",
    description:
      "End-to-end order processing with parallel inventory+fraud checks, high-value compliance branch, retrying payment charge, and LIFO saga compensation.",
    inputSchema: OrderFulfillmentInputSchema,
    run: async (ctx, input): Promise<OrderFulfillmentOutput> => {
      const totalCents = input.items.reduce(
        (acc, item) => acc + item.quantity * item.unitPriceCents,
        0,
      );

      const [reservation, fraud] = await ctx.parallel([
        () =>
          ctx.step(
            "reserve-inventory",
            () =>
              Promise.resolve({
                reservationId: `res_${input.orderId}`,
                itemCount: input.items.reduce((sum, i) => sum + i.quantity, 0),
              }),
            {
              outputSchema: ReservationOutputSchema,
              timeoutMs: 2_000,
              compensate: (out) => {
                hooks.onCompensate?.("reserve-inventory", `Released ${out.reservationId}`);
                return Promise.resolve();
              },
            },
          ),
        () =>
          ctx.step(
            "fraud-check",
            () => {
              const riskScore = totalCents >= 1_000_000 ? 45 : 12;
              return Promise.resolve({ riskScore, approved: riskScore < 80 });
            },
            {
              outputSchema: FraudOutputSchema,
              timeoutMs: 2_000,
            },
          ),
      ]);

      if (!fraud.approved) {
        throw new NonRetryableError(`Order "${input.orderId}" rejected by fraud screening.`);
      }

      const highValueReviewed = await ctx.when(
        "high-value-review",
        totalCents >= 500_000,
        () =>
          ctx
            .step("compliance-approval", () =>
              Promise.resolve({
                approvedBy: "risk-desk",
                reviewedAmountCents: totalCents,
              }),
            )
            .then(() => true),
        () => Promise.resolve(false),
      );

      const payment = await ctx.step(
        "charge-payment",
        (stepCtx) => {
          if (stepCtx.attempt <= input.simulatePaymentTransientFailures) {
            return Promise.reject(
              new Error(
                `Payment gateway transient error on attempt ${stepCtx.attempt} for ${input.orderId}`,
              ),
            );
          }
          return Promise.resolve({
            paymentId: `pay_${input.orderId}_${stepCtx.attempt}`,
            chargedCents: totalCents,
            currency: input.currency,
          });
        },
        {
          outputSchema: PaymentOutputSchema,
          timeoutMs: 3_000,
          retry: {
            maxAttempts: 4,
            initialDelayMs: 10,
            maxDelayMs: 200,
            backoffMultiplier: 2,
            jitterRatio: 0.15,
          },
          compensate: (out) => {
            hooks.onCompensate?.("charge-payment", `Refunded ${out.paymentId}`);
            return Promise.resolve();
          },
        },
      );

      const shipment = await ctx.step(
        "dispatch-shipment",
        () => {
          if (input.simulateDispatchFailure) {
            return Promise.reject(
              new NonRetryableError(`Carrier unavailable for order "${input.orderId}"`),
            );
          }
          return Promise.resolve({
            shipmentId: `shp_${input.orderId}`,
            carrier: "express-br",
          });
        },
        {
          retry: { maxAttempts: 2, initialDelayMs: 10, maxDelayMs: 50 },
        },
      );

      return {
        orderId: input.orderId,
        reservationId: reservation.reservationId,
        paymentId: payment.paymentId,
        shipmentId: shipment.shipmentId,
        totalCents,
        currency: input.currency,
        highValueReviewed,
      };
    },
  });
}

export const orderFulfillmentWorkflow = createOrderFulfillmentWorkflow();
