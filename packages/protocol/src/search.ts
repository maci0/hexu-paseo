import { z } from "zod";

export const TranscriptSearchRequestSchema = z.object({
  type: z.literal("search.transcripts.query.request"),
  requestId: z.string(),
  query: z.string().min(1).max(256),
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const TranscriptSearchHitSchema = z.object({
  agentId: z.string(),
  title: z.string().nullable(),
  kind: z.enum(["title", "user_message", "assistant_message", "reasoning", "tool_call", "turn"]),
  snippet: z.string(),
  callId: z.string().optional(),
  anchor: z
    .object({
      epoch: z.string(),
      seq: z.number().int().nonnegative(),
      turnId: z.string().nullable(),
      subagentId: z.string().nullable(),
    })
    .nullable(),
});

export const TranscriptSearchResponseSchema = z.object({
  type: z.literal("search.transcripts.query.response"),
  payload: z.object({
    requestId: z.string(),
    hits: z.array(TranscriptSearchHitSchema),
    nextCursor: z.number().int().nonnegative().nullable(),
    error: z.string().optional(),
  }),
});

export type TranscriptSearchRequest = z.infer<typeof TranscriptSearchRequestSchema>;
export type TranscriptSearchHit = z.infer<typeof TranscriptSearchHitSchema>;
export type TranscriptSearchResponse = z.infer<typeof TranscriptSearchResponseSchema>;
export type TranscriptSearchPage = Omit<TranscriptSearchResponse["payload"], "requestId" | "error">;
