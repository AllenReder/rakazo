import { ClientError, cursorCodec } from "@rakazo/core";
import { z } from "zod";

export class ArtifactListCursorError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Invalid artifact cursor");
    this.name = "ArtifactListCursorError";
  }
}

const ARTIFACT_LIST_CURSOR_PREFIX = "v1.";
const cursorIsoDate = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)))
  .transform((value) => new Date(value).toISOString());
const cursorText = z.string().refine((value) => !value.includes("\u0000"));
const ArtifactListCursorSchema = z.object({
  createdAt: cursorIsoDate,
  id: z
    .string()
    .min(1)
    .refine((value) => !value.includes("\u0000")),
  botId: cursorText.nullable(),
  groupId: cursorText.nullable().optional(),
  madeByBots: z.boolean().default(false),
  // Freezes the version set for this page sequence.
  asOf: cursorIsoDate,
});

export const artifactListCursor = cursorCodec(ArtifactListCursorSchema, {
  prefix: ARTIFACT_LIST_CURSOR_PREFIX,
  invalid: () => new ArtifactListCursorError(),
});
