import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import subagent from "../../extensions/subagent/index.ts";

export function createTempTracker() {
	const dirs: string[] = [];
	return {
		dir(prefix: string) {
			const path = mkdtempSync(join(tmpdir(), prefix));
			dirs.push(path);
			return path;
		},
		cleanup() {
			for (const path of dirs) rmSync(path, { recursive: true, force: true });
		},
	};
}

export function writeFile(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

export type FixtureUsage = {
	prompt_tokens?: number;
	completion_tokens?: number;
	total_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number };
};

const DEFAULT_FIXTURE_USAGE: FixtureUsage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };

function chunk(delta: object, finishReason: string | null, usage: FixtureUsage = DEFAULT_FIXTURE_USAGE): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-fixture",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(finishReason ? { usage } : {}),
	})}\n\n`;
}

export type ModelResponder = (body: any, controls: {
	writeText(text: string, usage?: FixtureUsage): void;
	writeDelta(text: string): void;
	callTool(name: string, args: object): void;
	res: ServerResponse;
}) => void;

export async function startModelFixture(respond: ModelResponder) {
	const requests: any[] = [];
	const server = createServer((req, res) => {
		if (req.headers.authorization !== "Bearer fixture-key") {
			res.writeHead(401).end("Missing fixture credential");
			return;
		}
		let raw = "";
		req.setEncoding("utf8").on("data", (part) => { raw += part; });
		req.on("end", () => {
			let body;
			try { body = JSON.parse(raw); } catch { res.writeHead(400).end("Invalid fixture request"); return; }
			requests.push(body);
			res.setHeader("content-type", "text/event-stream");
			const finish = (delta: object, reason: string, usage?: FixtureUsage) => {
				res.write(chunk(delta, null));
				res.write(chunk({}, reason, usage));
				res.end("data: [DONE]\n\n");
			};
			respond(body, {
				res,
				writeText(text, usage) {
					finish({ role: "assistant", content: text }, "stop", usage);
				},
				writeDelta(text) {
					res.write(chunk({ role: "assistant", content: text }, null));
				},
				callTool(name, args) {
					finish({ role: "assistant", tool_calls: [{
						index: 0, id: `call_${requests.length}`, type: "function",
						function: { name, arguments: JSON.stringify(args) },
					}] }, "tool_calls");
				},
			});
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Fixture must bind to a TCP port");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		close: () => new Promise<void>((resolve, reject) => {
			server.close((error) => error ? reject(error) : resolve());
			server.closeAllConnections();
		}),
	};
}

const MODEL = {
	id: "tracer-model",
	name: "Local Fixture",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 4096,
};

export function writePiSearchFixtures(agentDir: string): void {
	const bin = join(agentDir, "bin");
	mkdirSync(bin, { recursive: true });
	const header = `#!${process.execPath}\n`;
	const walk = `const fs=require('node:fs'),path=require('node:path');\nfunction walk(root){let out=[];for(const e of fs.readdirSync(root,{withFileTypes:true})){const p=path.join(root,e.name);if(e.isSymbolicLink())continue;if(e.isDirectory())out.push(...walk(p));else if(e.isFile())out.push(p)}return out}\n`;
	const rg = `${header}${walk}const a=process.argv.slice(2),d=a.indexOf('--'),pattern=a[d+1],root=a[d+2],globs=[];for(let i=0;i<a.length;i++)if(a[i]==='--glob')globs.push(a[i+1]);const exclude=(p)=>p.split(path.sep).includes('.git')&&globs.some(g=>g==='!.git/**'||g==='!**/.git/**');let re;try{re=new RegExp(pattern,a.includes('--ignore-case')?'i':'')}catch{process.exit(2)}for(const f of fs.statSync(root).isFile()?[root]:walk(root)){if(exclude(f))continue;let lines;try{lines=fs.readFileSync(f,'utf8').split(/\\r?\\n/)}catch{continue}for(let i=0;i<lines.length;i++){const hit=a.includes('--fixed-strings')?lines[i].includes(pattern):re.test(lines[i]);if(hit)process.stdout.write(JSON.stringify({type:'match',data:{path:{text:f},line_number:i+1,lines:{text:lines[i]+'\\n'}}})+'\\n')}}`;
	const fd = `${header}${walk}const a=process.argv.slice(2),d=a.indexOf('--'),pattern=a[d+1],root=a[d+2],skip=a.includes('--exclude')&&a[a.indexOf('--exclude')+1]==='.git';for(const f of walk(root)){if(skip&&f.split(path.sep).includes('.git'))continue;if(path.basename(f).includes(pattern.replaceAll('*','')))process.stdout.write(f+'\\n')}`;
	for (const [name, source] of [["rg", rg], ["fd", fd]] as const) {
		const path = join(bin, name);
		writeFileSync(path, source, { mode: 0o700 });
		chmodSync(path, 0o700);
	}
}

export function writeModelsConfig(agentDir: string, baseUrl: string, { reasoning = false } = {}) {
	writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: {
		testfixture: { api: "openai-completions", baseUrl, apiKey: "fixture-key", models: [{ ...MODEL, reasoning }] },
		otherfixture: { api: "openai-completions", baseUrl, apiKey: "fixture-key", models: [{ ...MODEL, id: "other-model", name: "Other Fixture", reasoning }] },
	} }));
}

export function sessionContext(cwd: string, baseUrl: string): any {
	const primary = { ...MODEL, provider: "testfixture", api: "openai-completions", baseUrl };
	const secondary = { ...MODEL, id: "other-model", name: "Other Fixture", provider: "otherfixture", api: "openai-completions", baseUrl };
	const models = [primary, secondary];
	return {
		cwd,
		model: primary,
		thinkingLevel: "off",
		modelRegistry: {
			find: (provider: string, modelId: string) => models.find((model) => model.provider === provider && model.id === modelId),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture-key" }),
		},
	};
}

export function loadExtension() {
	const tools = new Map<string, ToolDefinition<any, any>>();
	const usageRecords: any[] = [];
	subagent({
		registerTool: (tool: ToolDefinition<any, any>) => tools.set(tool.name, tool),
		registerCommand: () => {},
		on: () => () => {},
		appendUsage: (record: any) => usageRecords.push(record),
	} as unknown as ExtensionAPI);
	return { tools, usageRecords };
}
