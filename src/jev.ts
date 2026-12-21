import { z } from "zod";
import { JEV_TIMEOUT_MS } from "./limits.ts";

const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const QUESTION_ID = "decision";
const TOKENS_PER_MILLION = 1_000_000;

export const JEV_MODEL = "jev-latest";
export const JEV_USD_PER_MILLION_INPUT_TOKENS = 0.042;

export interface JevQuestion {
  instructions: string;
  criteria: Record<string, string>;
}

export interface JevAnswer {
  choice: string;
  confidence: number;
  probabilities: Record<string, number>;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export class JevError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JevError";
  }
}

const responseSchema = z.object({
  answers: z.record(
    z.string(),
    z.object({ choice: z.string(), confidence: z.number(), probabilities: z.record(z.string(), z.number()) }),
  ),
  usage: z.object({ input_tokens: z.number().default(0), output_tokens: z.number().default(0) }).default({ input_tokens: 0, output_tokens: 0 }),
});

export async function askJev(apiKey: string | undefined, state: string, question: JevQuestion): Promise<JevAnswer> {
  if (!apiKey) throw new JevError("TYPESAFE_API_KEY is not set");
  const body = JSON.stringify({ model: JEV_MODEL, state, questions: { [QUESTION_ID]: { type: "choice", ...question } } });
  const text = await post(apiKey, body);
  return parseAnswer(text, question);
}

async function post(apiKey: string, body: string): Promise<string> {
  let response: Response;
  try {
    response = await fetch(JEV_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(JEV_TIMEOUT_MS),
    });
    if (!response.ok) throw new JevError(`Jev answered HTTP ${response.status}`);
    return await response.text();
  } catch (error) {
    if (error instanceof JevError) throw error;
    throw new JevError(`Jev is unreachable: ${(error as Error).message}`);
  }
}

function parseAnswer(text: string, question: JevQuestion): JevAnswer {
  let parsed: z.infer<typeof responseSchema>;
  try {
    parsed = responseSchema.parse(JSON.parse(text));
  } catch (error) {
    throw new JevError(`Jev returned an unreadable answer: ${(error as Error).message}`);
  }
  const answer = parsed.answers[QUESTION_ID];
  if (!answer || !Object.hasOwn(question.criteria, answer.choice)) throw new JevError("Jev answered with no listed option");
  const inputTokens = parsed.usage.input_tokens;
  return {
    ...answer,
    inputTokens,
    outputTokens: parsed.usage.output_tokens,
    costUsd: (inputTokens * JEV_USD_PER_MILLION_INPUT_TOKENS) / TOKENS_PER_MILLION,
  };
}
