import { z } from "zod";

export const AsyncQuestionSchema = z.object({
  id: z.string(),
  question: z.string(),
  answer: z.string().nullable(),
});

export const AsyncQuestionListRequest = z.object({
  type: z.literal("agent.questions.list.request"),
  requestId: z.string(),
  agentId: z.string(),
});

export const AsyncQuestionAnswerRequest = AsyncQuestionListRequest.extend({
  type: z.literal("agent.questions.answer.request"),
  questionId: z.uuid(),
  answer: z.string().min(1).max(4000),
});

const ResultSchema = z.object({
  requestId: z.string(),
  agentId: z.string(),
  error: z.string().nullable(),
});

export const AsyncQuestionListResponse = z.object({
  type: z.literal("agent.questions.list.response"),
  payload: ResultSchema.extend({ items: z.array(AsyncQuestionSchema) }),
});

export const AsyncQuestionAnswerResponse = z.object({
  type: z.literal("agent.questions.answer.response"),
  payload: ResultSchema,
});
