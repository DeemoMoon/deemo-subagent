# Subagent Orchestration

This glossary defines how the implemented Pi-native v1 subagent extension delegates bounded work to independent agents while making authority, isolation, and results explicit across coding and office tasks. It describes the current extension contract and the vocabulary used by its tools, persisted Task Runs, and acceptance tests.

## Language

**Code-First Orchestration**:
A product posture in which software-engineering workflows receive the deepest built-in integration, while the same orchestration kernel supports bounded daily-office tasks.
_Avoid_: code-only, domain-neutral product

**Delegated Task**:
A bounded request from a parent agent to an independent child execution. A **Delegated Task** has one **Role Profile**, **Authority Policy**, **Workspace Strategy**, **Result Contract**, and **Approval Policy**.
_Avoid_: subtask, job, child prompt

**Task Scope**:
The Pi agent directory and workspace identity that bound which **Delegated Task**s a session can observe and control.
_Avoid_: project, working directory

**Task Run**:
One attempt to execute a **Delegated Task**. Retrying creates a new **Task Run** and retains the evidence of earlier attempts.
_Avoid_: task, retry

**Suspended Run**:
A non-terminal **Task Run** explicitly paused after its current Pi turn stops, retaining its Pi session and Run Workspace for later continuation.
_Avoid_: parent-disconnected task, retry

**Subagent Supervisor**:
The target Pi extension control plane that persists **Delegated Task** state and controls task executors independently of a Pi parent session. It does not implement a second model runtime.
_Avoid_: model runtime, separate agent platform

**Executor**:
The controlled Pi CLI child process that performs one **Task Run**, managed by the **Subagent Supervisor**.
_Avoid_: supervisor, agent profile

**Capability Bundle**:
A named, reviewed set of explicitly injected tools and resources for an **Executor**. A bundle declares its available operations and possible **Side Effect**s; it is not inherited from the user's global Pi environment.
_Avoid_: default extension set, ambient skill

**Input Resource**:
A file, skill, extension, or context item explicitly included in a **Capability Bundle** for a **Delegated Task**.
_Avoid_: ambient resource, default context

**Capability Requirement**:
The operation, quality constraint, and validation condition a **Delegated Task** requires without naming a concrete provider.
_Avoid_: tool name, implementation detail

**Provider**:
An implementation of one or more **Capability Requirement**s within a **Capability Bundle**. A provider declares its limits and whether it can produce a **Side Effect**.
_Avoid_: tool, executable

**Provider Descriptor**:
The declaration of a **Provider**'s capabilities, quality constraints, validation method, possible **Side Effect**s, and network, credential, or cost requirements.
_Avoid_: tool list, executable name

**Provider View**:
The Result Card projection of one **Provider** that contains its **Provider Descriptor**, current **Capability Probe** result, source, and availability. It is not itself the **Provider Descriptor**.
_Avoid_: provider descriptor (when referring to the view)

**Capability Probe**:
A runtime check that records whether a **Provider** is currently available and satisfies its **Provider Descriptor**.
_Avoid_: version guess

**Provider Registry**:
The **Subagent Supervisor** catalog of available **Provider**s and their **Provider Descriptor**s.
_Avoid_: global tool list, hard-coded provider map

**Role Profile**:
The named target policy that defines a **Delegated Task**'s specialty and maximum capabilities. A profile may restrict authority but cannot grant authority beyond the parent policy.
_Avoid_: persona, agent type, worker

**Authority Policy**:
The maximum operations a **Delegated Task** may perform, independent of whether a particular operation is approved now.
_Avoid_: permission prompt, tool list

**Workspace Strategy**:
The location, isolation arrangement, and lifecycle in which a **Delegated Task** reads or writes local material. Git worktrees and staged artifact directories are different strategies.
_Avoid_: mode, sandbox

**Run Workspace**:
The isolated workspace instance allocated to one **Task Run**. Resume reuses it; a new run receives a new instance.
_Avoid_: worktree, staging directory

**Result Contract**:
The required form of a **Delegated Task**'s usable result, such as findings, a **Reviewed Commit**, a **Staged Artifact**, or a proposed **External Action**.
_Avoid_: response format, output

**Result Validator**:
The independent check that evaluates a **Task Run** against its **Result Contract** and records the resulting evidence.
_Avoid_: child report, completion claim

**Result Card**:
The concise structured summary of a **Task Run**'s status, result references, validation evidence, limitations, and next actions.
_Avoid_: raw log, final output

**Approval Policy**:
The conditions under which a **Delegated Task** must obtain an explicit decision before exercising an allowed **Side Effect**.
_Avoid_: authority, capability

**Approval Token**:
A single-use, expiring approval bound to one **Task Run**, one **Side Effect**, its target, and its reviewed content or parameter summary.
_Avoid_: trusted session, blanket consent

**Side Effect**:
An operation that changes a managed resource or an external system. **Promotion**, **Integration**, destructive local changes, and an **External Action** are distinct kinds of Side Effect.
_Avoid_: output, read

**Staged Artifact**:
A candidate file or directory produced by a **Delegated Task** in its isolated task workspace. A **Staged Artifact** is not the requested final deliverable until **Promotion** completes.
_Avoid_: final file, draft in place

**Promotion**:
The approved office-artifact operation that copies or replaces a declared destination with a **Staged Artifact**.
_Avoid_: save, automatic publish

**Reviewed Commit**:
A specific Git commit together with its review conclusion, review scope, and verification evidence.
_Avoid_: reviewed change, approved diff

**Base State**:
The commit and workspace state, or the original artifact content digest, recorded before a **Delegated Task** begins so later delivery can detect drift.
_Avoid_: snapshot, latest version

**Integration**:
The approved code operation that applies a **Reviewed Commit** to its declared target branch or workspace. It is distinct from **Promotion**.
_Avoid_: promotion, automatic merge

**External Action**:
A **Side Effect** whose effect leaves the locally managed workspace, such as sending, uploading, submitting, or creating a remote record. An **External Action** is governed by an **Approval Policy**.
_Avoid_: output, local write

**Recovery Evidence**:
The recorded process identity, launch summary, heartbeat, event logs, and final-result data used to determine whether a **Task Run** remains observable after Supervisor recovery.
_Avoid_: recovered context

**Orphaned Run**:
A **Task Run** whose Executor cannot be reliably identified or observed from its **Recovery Evidence** after Supervisor recovery.
_Avoid_: paused task
