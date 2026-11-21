/**
 * agents.ts 的单测：agent 发现、frontmatter 解析、scope 覆盖、列表格式化。
 *
 * 全部在临时目录里跑（通过 PI_CODING_AGENT_DIR 把"用户目录"指过去），
 * 不读真实的 ~/.pi/agent/agents/。
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, describe, test } from "node:test";
import { type AgentConfig, discoverAgents, formatAgentList } from "../extensions/subagent/agents.ts";

const tempDirs: string[] = [];
let agentDir = "";
const originalEnv = process.env.PI_CODING_AGENT_DIR;

function tempDir(prefix = "subagent-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeAgent(dir: string, file: string, content: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, file), content);
}

function agentFile(frontmatter: string, body = "你是测试 agent。"): string {
	return `---\n${frontmatter}\n---\n\n${body}\n`;
}

beforeEach(() => {
	agentDir = tempDir();
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

after(() => {
	if (originalEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalEnv;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("discoverAgents：用户级", () => {
	test("解析 name/description/tools/model 与正文", () => {
		writeAgent(
			join(agentDir, "agents"),
			"scout.md",
			agentFile("name: scout\ndescription: 只读侦察\ntools: read, grep\nmodel: workbuddy/deepseek-v4.1-flash"),
		);
		const { agents, projectAgentsDir } = discoverAgents(tempDir(), "user");
		assert.equal(projectAgentsDir, null);
		assert.equal(agents.length, 1);
		const [agent] = agents;
		assert.ok(agent);
		assert.equal(agent.name, "scout");
		assert.equal(agent.description, "只读侦察");
		assert.deepEqual(agent.tools, ["read", "grep"]);
		assert.equal(agent.model, "workbuddy/deepseek-v4.1-flash");
		assert.equal(agent.source, "user");
		assert.equal(agent.systemPrompt.trim(), "你是测试 agent。");
		assert.equal(agent.filePath, join(agentDir, "agents", "scout.md"));
	});

	test("tools 用 YAML 数组写法也能解析", () => {
		writeAgent(join(agentDir, "agents"), "a.md", agentFile("name: a\ndescription: d\ntools: [read, bash]"));
		const [agent] = discoverAgents(tempDir(), "user").agents;
		assert.deepEqual(agent?.tools, ["read", "bash"]);
	});

	test("没有 tools 字段就是 undefined（= 继承全部工具）", () => {
		writeAgent(join(agentDir, "agents"), "a.md", agentFile("name: a\ndescription: d"));
		const [agent] = discoverAgents(tempDir(), "user").agents;
		assert.equal(agent?.tools, undefined);
		assert.equal(agent?.model, undefined);
	});

	test("tools 里非法类型被丢弃，不抛异常", () => {
		writeAgent(
			join(agentDir, "agents"),
			"a.md",
			agentFile("name: a\ndescription: d\ntools:\n  - read\n  - 42"),
		);
		const [agent] = discoverAgents(tempDir(), "user").agents;
		assert.deepEqual(agent?.tools, ["read"]);
	});

	test("缺 name 或 description 的文件被跳过", () => {
		writeAgent(join(agentDir, "agents"), "no-name.md", agentFile("description: d"));
		writeAgent(join(agentDir, "agents"), "no-desc.md", agentFile("name: n"));
		writeAgent(join(agentDir, "agents"), "ok.md", agentFile("name: ok\ndescription: d"));
		const { agents } = discoverAgents(tempDir(), "user");
		assert.deepEqual(agents.map((a) => a.name), ["ok"]);
	});

	test("只认 .md，其他文件忽略", () => {
		writeAgent(join(agentDir, "agents"), "README.txt", "x");
		writeAgent(join(agentDir, "agents"), "a.md", agentFile("name: a\ndescription: d"));
		assert.equal(discoverAgents(tempDir(), "user").agents.length, 1);
	});

	test("目录不存在时返回空列表", () => {
		assert.deepEqual(discoverAgents(tempDir(), "user").agents, []);
	});
});

describe("discoverAgents：项目级与 scope", () => {
	function setupProject(): string {
		const project = tempDir("subagent-proj-");
		const nested = join(project, "packages", "app");
		mkdirSync(nested, { recursive: true });
		writeAgent(join(project, ".pi", "agents"), "local.md", agentFile("name: local\ndescription: 项目内"));
		writeAgent(join(agentDir, "agents"), "local.md", agentFile("name: local\ndescription: 用户级"));
		writeAgent(join(agentDir, "agents"), "global.md", agentFile("name: global\ndescription: 用户独有"));
		return nested;
	}

	test("从子目录向上找到最近的 .pi/agents", () => {
		const cwd = setupProject();
		const { projectAgentsDir } = discoverAgents(cwd, "both");
		assert.ok(projectAgentsDir?.endsWith(join(".pi", "agents")));
	});

	test("scope=both 时项目级覆盖同名用户级", () => {
		const cwd = setupProject();
		const { agents } = discoverAgents(cwd, "both");
		const local = agents.find((a) => a.name === "local");
		assert.equal(local?.source, "project");
		assert.equal(local?.description, "项目内");
		assert.ok(agents.some((a) => a.name === "global"));
	});

	test("scope=user 时看不到项目级", () => {
		const cwd = setupProject();
		const { agents } = discoverAgents(cwd, "user");
		assert.deepEqual(agents.map((a) => a.name).sort(), ["global", "local"]);
		assert.equal(agents.find((a) => a.name === "local")?.source, "user");
	});

	test("scope=project 时不加载用户级", () => {
		const cwd = setupProject();
		const { agents } = discoverAgents(cwd, "project");
		assert.deepEqual(agents.map((a) => a.name), ["local"]);
	});

	test("没有项目级目录时 scope=project 返回空", () => {
		writeAgent(join(agentDir, "agents"), "global.md", agentFile("name: global\ndescription: d"));
		assert.deepEqual(discoverAgents(tempDir(), "project").agents, []);
	});
});

describe("formatAgentList", () => {
	const agent = (name: string): AgentConfig => ({
		name,
		description: `${name} 的说明`,
		systemPrompt: "",
		source: "user",
		filePath: `/tmp/${name}.md`,
	});

	test("空列表", () => {
		assert.deepEqual(formatAgentList([], 5), { text: "none", remaining: 0 });
	});

	test("带 source 与剩余数量", () => {
		const out = formatAgentList([agent("a"), agent("b"), agent("c")], 2);
		assert.equal(out.text, "a (user): a 的说明; b (user): b 的说明");
		assert.equal(out.remaining, 1);
	});

	test("全部列出时 remaining 为 0", () => {
		assert.equal(formatAgentList([agent("a")], 10).remaining, 0);
	});
});
