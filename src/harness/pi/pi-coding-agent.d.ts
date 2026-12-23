declare module "@earendil-works/pi-coding-agent" {
  interface BashExecOptions {
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    [option: string]: unknown;
  }

  interface BashOperations {
    exec(command: string, cwd: string, options: BashExecOptions): Promise<unknown>;
  }

  export interface PiTool {
    execute(id: unknown, params: unknown, signal: unknown, onUpdate: unknown, context: unknown): unknown;
    [field: string]: unknown;
  }

  export interface ToolCallEvent {
    toolName: string;
    input: unknown;
  }

  export type ToolCallDecision = { block: true; reason: string } | undefined;

  export interface ExtensionAPI {
    registerTool(tool: PiTool): void;
    on(event: "tool_call", handler: (event: ToolCallEvent, context: { cwd: string }) => ToolCallDecision): void;
  }

  export function createLocalBashOperations(): BashOperations;
  export function createBashTool(cwd: string, options: { operations: BashOperations }): PiTool;
}
