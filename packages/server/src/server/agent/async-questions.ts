import { randomUUID } from "node:crypto";

export const MAX_QUESTION_LENGTH = 4000;
const MAX_PENDING = 20;
const MAX_HISTORY = 50;

interface Question {
  id: string;
  question: string;
  answer: string | null;
}

interface Entry extends Question {
  delivery?: { answer: string; result: Promise<void> };
}

export class AsyncQuestions {
  private readonly byAgent = new Map<string, Map<string, Entry>>();

  ask(agentId: string, question: string): { questionId: string } {
    const entries = this.byAgent.get(agentId) ?? new Map<string, Entry>();
    if ([...entries.values()].filter((entry) => entry.answer === null).length >= MAX_PENDING) {
      throw new Error("This agent has too many pending questions");
    }
    const id = randomUUID();
    entries.set(id, { id, question, answer: null });
    this.byAgent.set(agentId, entries);
    return { questionId: id };
  }

  list(agentId: string): Question[] {
    return Array.from(this.byAgent.get(agentId)?.values() ?? [], ({ id, question, answer }) => ({
      id,
      question,
      answer,
    }));
  }

  async answer(
    agentId: string,
    id: string,
    answer: string,
    enqueue: (text: string) => Promise<void>,
  ): Promise<void> {
    const entries = this.byAgent.get(agentId);
    const entry = entries?.get(id);
    if (!entries || !entry) throw new Error("Question not found");
    if (entry.answer === answer) return;
    if (entry.answer !== null || (entry.delivery && entry.delivery.answer !== answer)) {
      throw new Error("Question already has an answer");
    }
    if (entry.delivery) return entry.delivery.result;

    const result = Promise.resolve()
      .then(() => enqueue(`Answer to question ${id}:\n${entry.question}\n\n${answer}`))
      .then(() => {
        entry.answer = answer;
        entries.delete(id);
        entries.set(id, entry);
        const history = [...entries.values()].filter((item) => item.answer !== null);
        if (history.length > MAX_HISTORY) entries.delete(history[0].id);
      })
      .finally(() => {
        delete entry.delivery;
      });
    entry.delivery = { answer, result };
    return result;
  }
}

// MCP catalogs and client sessions share the same daemon-owned manager.
const queues = new WeakMap<object, AsyncQuestions>();

export function asyncQuestionsFor(manager: object): AsyncQuestions {
  const existing = queues.get(manager);
  if (existing) return existing;
  const queue = new AsyncQuestions();
  queues.set(manager, queue);
  return queue;
}
