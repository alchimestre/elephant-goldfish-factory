export function log(message: string): void {
  console.error(`[factory ${new Date().toISOString()}] ${message}`);
}

export function tail(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(text.length - maxChars) : text;
}
