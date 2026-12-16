/**
 * Strict LF-delimited line assembler for JSONL/RPC streams.
 *
 * RPC stdout records are separated only by LF (an optional preceding CR is
 * tolerated). In particular, this must not split on U+2028/U+2029 the way
 * Node's readline does.
 */
export function createLineAssembler(onLine) {
	let buffer = "";
	return {
		push(data) {
			const lines = data.split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			for (const rawLine of lines) {
				const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				onLine(line);
			}
		},
		pending() {
			return buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
		},
	};
}
