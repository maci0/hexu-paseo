import type { TranscriptSearchRequest, TranscriptSearchResponse } from "@getpaseo/protocol/search";
import type { Logger } from "pino";
import type { TranscriptIndex } from "./transcript-index.js";

export async function queryTranscripts(
  index: TranscriptIndex | undefined,
  request: TranscriptSearchRequest,
  allowsAgent: (id: string) => boolean,
  logger: Logger,
): Promise<TranscriptSearchResponse> {
  const type = "search.transcripts.query.response";
  const { requestId } = request;
  if (index) {
    try {
      return { type, payload: { requestId, ...(await index.query(request, allowsAgent)) } };
    } catch (error) {
      logger.debug({ err: error }, "Transcript search failed");
    }
  }
  return {
    type,
    payload: { requestId, hits: [], nextCursor: null, error: "Transcript search is unavailable" },
  };
}
