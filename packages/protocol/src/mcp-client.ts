import { z } from "zod";

export const McpImportSourceSchema = z.enum(["desktop", "cli_json", "toml", "editor"]);

export const McpClientPreviewRequestSchema = z.object({
  type: z.literal("mcp.client.preview.request"),
  requestId: z.string(),
  source: McpImportSourceSchema,
});

export const McpClientProbeRequestSchema = z.object({
  type: z.literal("mcp.client.probe.request"),
  requestId: z.string(),
  previewId: z.string().uuid(),
  index: z.number().int().min(0).max(99),
});

export const McpClientPreviewResponseSchema = z.object({
  type: z.literal("mcp.client.preview.response"),
  payload: z.object({
    requestId: z.string(),
    status: z.enum(["ready", "missing", "unreadable", "superseded"]),
    previewId: z.string().optional(),
    skipped: z.number().int().optional(),
    entries: z.array(
      z.object({
        index: z.number().int(),
        name: z.string(),
        transport: z.enum(["stdio", "http", "sse"]),
      }),
    ),
  }),
});

export const McpClientProbeResponseSchema = z.object({
  type: z.literal("mcp.client.probe.response"),
  payload: z.object({
    requestId: z.string(),
    status: z.enum([
      "connected",
      "authorization_required",
      "credentials_missing",
      "credentials_rejected",
      "connection_failed",
      "preview_expired",
      "busy",
    ]),
    details: z
      .object({
        tools: z.number().int(),
        resources: z.number().int(),
        templates: z.number().int(),
        truncated: z.boolean(),
      })
      .optional(),
  }),
});
