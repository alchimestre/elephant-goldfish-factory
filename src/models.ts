import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { MODELS_FILE } from "./paths.ts";

const modelPin = z.strictObject({
  harness: z.enum(["hermes", "pi"]),
  provider: z.string().min(1),
  model: z.string().min(1),
  effort: z.string().min(1),
});

const modelsSchema = z.strictObject({ elephant: modelPin, implementer: modelPin, escalation: modelPin, plan_reviewer: modelPin, code_reviewer: modelPin });

export type ModelPin = z.infer<typeof modelPin>;
export type Models = z.infer<typeof modelsSchema>;

export function loadModels(file: string = MODELS_FILE): Models {
  return modelsSchema.parse(parse(readFileSync(file, "utf8")));
}
