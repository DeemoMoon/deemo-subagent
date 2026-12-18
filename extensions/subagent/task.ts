export const MAX_TASK_LENGTH = 16_000;

export function taskValidationError(task: unknown): string | undefined {
	if (typeof task !== "string" || !task.trim() || task.length > MAX_TASK_LENGTH || task.includes("\0")) {
		return `Provide a nonempty task of at most ${MAX_TASK_LENGTH} characters without NUL bytes.`;
	}
}
