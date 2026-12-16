/**
 * Strict LF-delimited line assembler for JSONL/RPC streams.
 *
 * The implementation lives in `line.mjs` so both the TypeScript Pi extension
 * and the plain-ESM Supervisor share exactly one assembler.
 */
export interface LineAssembler {
	push(data: string): void;
	/** Tail that has not yet terminated with a newline. */
	pending(): string;
}

export { createLineAssembler } from "./line.mjs";
