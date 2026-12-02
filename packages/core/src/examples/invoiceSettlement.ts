import { z } from "zod";

import { defineWorkflow } from "../engine.js";
import { NonRetryableError } from "../errors.js";

export const InvoiceSettlementInputSchema = z
  .object({
    invoiceId: z.string().min(1).max(64),
    merchantId: z.string().min(1).max(64),
    grossAmountCents: z.number().int().positive().max(1_000_000_000),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .default("BRL"),
    feeBps: z.number().int().min(0).max(1_000).default(250),
    taxExempt: z.boolean().default(false),
    simulateNotificationFailure: z.boolean().default(false),
  })
  .strict();

export type InvoiceSettlementInput = z.infer<typeof InvoiceSettlementInputSchema>;

export interface InvoiceSettlementOutput {
  readonly invoiceId: string;
  readonly grossAmountCents: number;
  readonly feeCents: number;
  readonly taxWithheldCents: number;
  readonly netAmountCents: number;
  readonly transferId: string;
  readonly notificationsSent: readonly string[];
}

export const invoiceSettlementWorkflow = defineWorkflow({
  name: "invoice-settlement",
  version: "1.0.0",
  description:
    "Merchant invoice settlement with integer-cents fee calculation, conditional tax withholding, bank payout with compensation, and parallel receipt notifications.",
  inputSchema: InvoiceSettlementInputSchema,
  run: async (ctx, input): Promise<InvoiceSettlementOutput> => {
    const fees = await ctx.step("calculate-fees", () => {
      const feeCents = Math.round((input.grossAmountCents * input.feeBps) / 10_000);
      return Promise.resolve({ feeCents });
    });

    const taxWithheldCents = await ctx.when(
      "apply-tax-withholding",
      !input.taxExempt,
      () =>
        ctx
          .step("withhold-tax", () => {
            const tax = Math.round((input.grossAmountCents * 150) / 10_000);
            return Promise.resolve({ taxCents: tax });
          })
          .then((res) => res.taxCents),
      () => Promise.resolve(0),
    );

    const netAmountCents = input.grossAmountCents - fees.feeCents - taxWithheldCents;
    if (netAmountCents <= 0) {
      throw new NonRetryableError(
        `Net settlement amount must be positive for invoice "${input.invoiceId}".`,
      );
    }

    const payout = await ctx.step(
      "settle-bank-transfer",
      () =>
        Promise.resolve({
          transferId: `trf_${input.invoiceId}`,
          settledCents: netAmountCents,
        }),
      {
        retry: { maxAttempts: 3, initialDelayMs: 10, maxDelayMs: 100 },
        compensate: () => Promise.resolve(),
      },
    );

    const [emailResult, webhookResult] = await ctx.parallel([
      () =>
        ctx.step("send-receipt-email", () =>
          Promise.resolve({ channel: "email", recipient: `${input.merchantId}@example.invalid` }),
        ),
      () =>
        ctx.step("emit-settlement-webhook", () => {
          if (input.simulateNotificationFailure) {
            throw new NonRetryableError(`Merchant webhook endpoint rejected ${input.invoiceId}`);
          }
          return Promise.resolve({ channel: "webhook", transferId: payout.transferId });
        }),
    ]);

    return {
      invoiceId: input.invoiceId,
      grossAmountCents: input.grossAmountCents,
      feeCents: fees.feeCents,
      taxWithheldCents,
      netAmountCents,
      transferId: payout.transferId,
      notificationsSent: [emailResult.channel, webhookResult.channel],
    };
  },
});
