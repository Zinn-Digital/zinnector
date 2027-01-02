/** Types for the generator, so `command-reference.test.ts` type-checks under `strict`. */
import type { Command } from "commander";

export interface ReferenceArgument {
  name: string;
  required: boolean;
  variadic: boolean;
  description: string;
}
export interface ReferenceOption {
  flags: string;
  description: string;
  default?: unknown;
}
export interface ReferenceExample {
  command: string;
  output?: string;
  note?: string;
}
export interface ReferenceCommand {
  name: string;
  usage: string;
  description: string;
  arguments: ReferenceArgument[];
  options: ReferenceOption[];
  subcommands: ReferenceCommand[];
  example?: ReferenceExample | null;
}
export interface Reference {
  version: string;
  rootOptions: { flags: string; description: string }[];
  commands: ReferenceCommand[];
}

export const JSON_PATH: string;
export const EXAMPLES_PATH: string;
export const README_PATH: string;
export const KB_PATH: string;
export const README_START: string;
export const README_END: string;
export function describeCommand(
  cmd: Command,
  parentPath?: string,
  published?: Partial<PublishedState>,
): ReferenceCommand;
export interface PublishedState {
  version: string;
  unpublished?: Record<string, string>;
  unpublishedOptions?: Record<string, string>;
}
export function describeProgram(program: Command, published?: PublishedState): Reference;
export function isPublished(name: string, published: PublishedState): boolean;
export function flatten(commands: ReferenceCommand[], out?: ReferenceCommand[]): ReferenceCommand[];
export function withExamples(reference: Reference, examples: Record<string, unknown>): Reference;
export function cell(s: unknown): string;
export function renderCommandMarkdown(c: ReferenceCommand, opts?: { depth?: number }): string;
export function renderReadmeSection(reference: Reference): string;
export function renderKbArticle(reference: Reference): string;
export function brandMarks(text: string): string;
export function spliceReadme(readme: string, section: string): string;
export function loadProgram(): Promise<Command>;
export function renderAll(
  program: Command,
  examples: Record<string, unknown>,
): { json: string; readmeSection: string; kb: string; reference: Reference };
