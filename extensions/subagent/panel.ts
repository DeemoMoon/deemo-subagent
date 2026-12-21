import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** 与 deemo-style 的会话信息面板保持同一套尺寸和边框语言。 */
export const FRAME_EXTRA = 4;
export const MIN_INNER = 54;
export const MAX_INNER = 74;
export const TERMINAL_MARGIN = 4;

export function panelInnerWidth(terminalCols: number): number {
	return Math.max(1, Math.min(MAX_INNER, terminalCols - FRAME_EXTRA - TERMINAL_MARGIN));
}

export function panelWidth(terminalCols: number): number {
	return panelInnerWidth(terminalCols) + FRAME_EXTRA;
}

export function edgePads(total: number, textWidth: number): { left: number; right: number } {
	const fill = Math.max(0, total - 4 - textWidth);
	const left = Math.floor(fill / 2);
	return { left, right: fill - left };
}

export function fitToWidth(text: string, width: number): string {
	const clipped = truncateToWidth(text, Math.max(1, width), "…");
	return clipped + " ".repeat(Math.max(0, width - visibleWidth(clipped)));
}

export type PanelRowSpec = {
	text?: string;
	/** 当前焦点行：使用主题的 accent 箭头。 */
	focus?: boolean;
	/** 滚动时优先保持可见的行。 */
	anchor?: boolean;
	blank?: boolean;
	/** 已经是完整渲染好的行，不再加两列缩进。 */
	raw?: boolean;
};

export type PanelLayout = { lines: string[]; anchorLine?: number; anchorEndLine?: number };

export function layoutPanelRows(rows: PanelRowSpec[], width: number, theme: Theme): PanelLayout {
	const lines: string[] = [];
	let anchorLine: number | undefined;
	let anchorEndLine: number | undefined;
	const markAnchor = (start: number, end: number) => {
		if (anchorLine === undefined) {
			anchorLine = start;
			anchorEndLine = end;
		}
	};
	for (const row of rows) {
		if (row.raw) {
			const start = lines.length;
			if (row.anchor) markAnchor(start, start);
			lines.push(row.text ?? "");
			continue;
		}
		if (row.blank || !row.text) {
			const start = lines.length;
			if (row.anchor) markAnchor(start, start);
			lines.push("");
			continue;
		}
		const prefix = row.focus ? theme.fg("accent", "› ") : "  ";
		const wrapped = wrapTextWithAnsi(row.text, Math.max(1, width - 2));
		const start = lines.length;
		wrapped.forEach((line, index) => lines.push(`${index === 0 ? prefix : "  "}${line}`));
		if (row.anchor) markAnchor(start, lines.length - 1);
	}
	return { lines, anchorLine, anchorEndLine };
}

export function framePanel(
	title: string,
	body: string[],
	hint: string,
	width: number,
	theme: Theme,
): string[] {
	const total = Math.max(1, width);
	if (total < FRAME_EXTRA + 1) return body.map((line) => truncateToWidth(line, total, "…"));
	const inner = total - FRAME_EXTRA;
	const border = (text: string) => theme.fg("borderMuted", text);
	const titleText = truncateToWidth(title, Math.max(1, total - 5), "…");
	const topFill = Math.max(0, total - 4 - visibleWidth(titleText) - 1);
	const top = `${border("╭─")} ${theme.bold(theme.fg("accent", titleText))}${border(` ${"─".repeat(topFill)}╮`)}`;
	const bodyLines = (body.length ? body : [""]).map((line) => `${border("│")} ${fitToWidth(line, inner)} ${border("│")}`);
	const hintText = truncateToWidth(hint, Math.max(0, total - 4), "…");
	const { left, right } = edgePads(total, visibleWidth(hintText));
	const bottom = `${border("╰")}${border("─".repeat(left))} ${theme.fg("muted", hintText)} ${border("─".repeat(right))}${border("╯")}`;
	return [top, ...bodyLines, bottom];
}

/** 给定终端行数和内容行数，计算视口高度。 */
export function panelViewport(terminalRows: number, lineCount: number): number {
	const available = Math.max(1, terminalRows - 4);
	return Math.max(1, Math.min(lineCount, available));
}

export function clampTop(top: number, lineCount: number, viewport: number): number {
	return Math.max(0, Math.min(top, Math.max(0, lineCount - viewport)));
}

export type PanelScroll = { top: number; viewport: number; lines: string[]; position: string };

/** 计算面板视口；有锚点时保证整段锚点内容可见，否则只夹住当前位置。 */
export function scrollPanel(layout: PanelLayout, terminalRows: number, currentTop: number): PanelScroll {
	const viewport = panelViewport(terminalRows, layout.lines.length);
	let top = clampTop(currentTop, layout.lines.length, viewport);
	if (layout.anchorLine !== undefined) {
		const end = layout.anchorEndLine ?? layout.anchorLine;
		if (layout.anchorLine < top) top = layout.anchorLine;
		if (end >= top + viewport) top = end - viewport + 1;
		top = clampTop(top, layout.lines.length, viewport);
	}
	const position = layout.lines.length > viewport ? `  ${top + 1}-${Math.min(layout.lines.length, top + viewport)}/${layout.lines.length}` : "";
	return { top, viewport, lines: layout.lines.slice(top, top + viewport), position };
}
