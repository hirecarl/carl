# 0031: Run Python for analysis in the code sandbox, offline, with files back in the thread

- Status: Proposed
- Date: 2026-12-08
- Deciders: Ikem
- Builds on: [0006](0006-code-sandbox.md), [0018](0018-paid-before-use.md), [0023](0023-coding-pilot-tool-loop-and-github.md), [0028](0028-tools-at-scale.md)

## Context
The weekly pulse job ("pull numbers, analyse, chart, post") needs Carl to compute over tool results and post a chart or a spreadsheet. Carl already runs a container per thread (the `CodeSandbox` Durable Object), but only the GitHub issue-to-PR flow uses it. Chat replies can attach only CSVs that the model writes cell by cell (`attach_csv`).

## Decision
Chat and MCP replies get a `run_python` tool that runs a script in the thread's existing sandbox. Files the script writes to `out/` are attached to the reply.

- **Stack.** Python 3 with pandas, numpy, matplotlib (Agg), openpyxl and ReportLab, from Debian's packages in `container/Dockerfile`. The image includes `carl_report.Report` for PDF reports with text, tables and matplotlib figures. Nothing is installed at run time.
- **Inputs.** The model passes up to 10 text files, 1 MiB in total. Each one is either inline content or a stored `call_tool` result passed by its `r_…` handle, so large tool results reach the script without the model copying them. They are written to `in/`.
- **Outputs.** The tool returns the exit code and the last 16 KiB of stdout and stderr, labeled untrusted. The sandbox returns regular files from `out/` with an allowed type (png, jpg, svg, pdf, xlsx, csv, txt, json, md), at most 5 files, 1 MiB each and 4 MiB in total. It lists what it left out and why.
- **Limits.** Each run gets 1 to 120 seconds, 60 by default, and never more than the task has left. The script runs as the unprivileged `carl` user (the same `setpriv` path as coding), in its own session, with `RLIMIT_AS` 2 GiB, `RLIMIT_FSIZE` 64 MiB, `RLIMIT_NPROC` 128 and a CPU limit. Its environment holds only locale, matplotlib and thread-count variables, so there are no secrets in it.
- **No network.** Analysis starts the container with `enableInternet: false`. The Durable Object stores which mode the running container has and restarts it when a command needs the other one. Coding keeps internet access for `git clone` and test suites. Data comes in as inputs instead of being fetched from the script. Egress interception is still unverified on Cloudflare (ADR 0006), so "no network" is the only egress policy we can enforce today.
- **Lifetime.** Each task gets its own working directory, `/workspace/analysis/<task>/`, kept between its runs. A new task deletes the directories of earlier tasks. When a task that ran code ends, Carl destroys the container, so no data outlives the reply. That includes a task that pauses for an approval: its files do not survive the pause.
- **Billing.** Each run reserves a `sandbox` spend for its timeout plus 30 seconds at the `standard-1` rate (`quoteSandboxCost`, as for coding). It settles to the elapsed whole seconds, at least one, and releases the reservation if the run never started. Member and workspace limits apply through `reserve`, as for every other spend. A reservation refused for a limit or a zero balance ends the task with the usual limit message.
- **Policy: Auto.** The tool reads and computes. It cannot write anywhere outside the reply: no network, no credentials, and its only output is attachments in the same thread. It is therefore not gated by the untrusted-content rule of ADR 0012, even after the task has read tool results.
- **One attachment path.** `attach_csv` and `run_python` add files through one `Attachments` list with the same limits. The files go out after the answer through the existing `files.getUploadURLExternal` and `files.completeUploadExternal` flow, with file-generic failure notices.
- **Mode handling.** Without the `CODE_SANDBOX` binding (self-host without Workers Paid), the tool is not offered. The model is told running code is off and that an admin can turn it on with `pnpm deploy:sandbox`. Hosted always binds the sandbox. Analysis needs only the binding, not the GitHub App.

## Consequences
- The weekly pulse works end to end once its data sources are connected: MCP results go in by handle, and the PNG and XLSX come back in the thread.
- The image grows by Debian's scientific Python stack. Versions follow bookworm (pandas 1.5, matplotlib 3.6), not the latest releases.
- A script cannot fetch a URL or install a package. A member who needs other data has to connect it as a tool first.
- Destroying the container at the end of a task means every reply that runs code pays for a cold start (about 1 to 3 seconds).
- Coding and analysis share a thread's container. A coding task restarts it with internet access, and an analysis run restarts it without.

## Alternatives considered
- Internet on for analysis: simpler, but a prompt-injected script could send tool results anywhere.
- `pip install` at run time: slow, needs the network, and the packages are unpinned.
- A hosted code interpreter (E2B or a provider's code execution tool): a second vendor, or ties analysis to one model provider (ADR 0006).
- Charts from a chart URL service such as QuickChart: no computation, and the data leaves to a third party.
- A second container class for analysis: more configuration and deploy steps for the same image and limits.
