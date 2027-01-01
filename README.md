<p align="center">
  <img src="assets/hero.png" alt="CogmemAi: Safe, Persistent Memory for Any Ai System" width="800">
</p>

[![npm version](https://img.shields.io/npm/v/cogmemai-mcp)](https://www.npmjs.com/package/cogmemai-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![CogmemAi on Glama](https://glama.ai/mcp/servers/hifriendbot/cogmemai-mcp/badges/score.svg)](https://glama.ai/mcp/servers/hifriendbot/cogmemai-mcp)
[![Quantum Safe](https://img.shields.io/badge/🛡%EF%B8%8F_Quantum-Safe-02ffba?style=flat&labelColor=1a1a2e)](https://hifriendbot.com/developer/)

# CogmemAi: The Smart, Safe, Persistent Memory That Keeps Ai in Line

**It remembers what matters, keeps the work in scope, stops any action that breaks the rules you set before it happens, checks what your Ai did against what you asked, and tunes itself with use. For assistants, agents, robots, vehicles and code.**

<p align="center">
  <img src="assets/demo.svg" alt="CogmemAi demo: your Ai assistant remembers your project across sessions" width="800">
</p>

Every rogue-Ai story is the same story: an Ai acted, and nothing stood between the decision and the damage. CogmemAi is the part that stands there. It is a portable memory layer that gives any Ai system persistent recall across sessions, devices, users, and teams, captures knowledge autonomously even when your Ai forgets to save, keeps each project in scope with a plain-English intent document, enforces the rules you save before an action happens, reviews finished work against your intent, and tunes its own recall as you use it. **Among the top published scores on LongMemEval**, a long-term memory benchmark ([the result](https://hifriendbot.com/tech/)). Quantum-safe encryption. Works with Claude Code, Cursor, Windsurf, Cline, Continue, and any MCP-compatible tool. Switch editors, switch models, switch machines: your knowledge stays, and so do your rules. Not just one score on a test: the most complete, and the safest, Ai memory system available.

## What's New in v3

### Updated Dependencies (v3.35.2)

The libraries that check tool input and serve HTTP are on their current releases (zod 4, MCP SDK 1.32, Express 4.22). Every tool takes the same input and gives the same results as before. Only the wording of some input error messages changed.

### The Guard Reads Quotes as the Shell Does (v3.35.1)

The guard now reads a command from left to right, the way the shell does. An apostrophe inside double quotes, an escaped quote or an apostrophe in a comment no longer hides the command that follows, so `git commit -m "it's a fix" && rm -rf /var/www` is stopped. A command inside `"$(...)"` is judged too. So is one inside `$(...)` in the lines of a heredoc that the shell expands. A dangerous command that is only quoted, in a commit message, a grep pattern or an echo, stays allowed.

### Profiles, a Recall Test and a Never-Store List (v3.35.0)

- **Profiles.** `npx cogmemai-mcp profile use coding` adds eight short rules to the project in the current folder: what to remember, what not to save, when to look things up, and when to ask first. `setup` offers it at the end when you run it in a project folder, and the default answer is no. See [Profiles](#profiles).
- **Recall test.** `profile test questions.json` asks your own questions and reports whether the memory you expect comes back first, or in the top 5.
- **Never-store list.** The account owner can list words and phrases on the dashboard. CogmemAi will not save a new memory that contains one of them, with the exceptions listed under [Never-store list](#never-store-list).

### Setup Files Your README Under Its Project (v3.34.2)

When `setup` offers to load your README or CLAUDE.md, the memories it makes are now saved under the project in that folder, so they load in the sessions you open there. `import_memories` works again in cloud mode, and importing a backup from the dashboard puts each memory back in the project it came from.

### Maintenance Release: Guard, Shell Commands, Hybrid Sync, Retries (v3.34.1)

Fixes in the guard, in the commands the package runs, in hybrid sync, in retries and in the scrubber. Upgrade if you use the hooks on Windows: a `git.cmd` in a project folder could be run in place of git.

- **Guard.** A saved rule now reads a quoted single word as the word, so `npm "publish"` matches a rule about `npm publish`. A command handed to a shell is judged in more of its spellings: `bash --login -c`, `bash -euo pipefail -c`, `bash.exe -c`, `ksh -c`, a `$'...'` string, `eval '...'`, and a heredoc that feeds a shell on any line. A heredoc that only writes a file (`cat <<'EOF' > notes.md`) is no longer read as commands. A saved pattern that never finishes is set aside for that command and named in the log, and `guard sync` names a `GUARD:` line that is not a valid regex. The rule cache is replaced whole when it is rewritten.
- **Commands the package runs.** Git is started without a shell, with its arguments passed one by one, and on Windows a `git.cmd`, `git.bat` or `git.exe` in the project folder is no longer picked up in place of git. `migrate gate --since` and the saved state behind `get_file_changes` are checked before they reach git, and `setup` accepts only a key shaped like a key.
- **Hybrid mode.** A memory saved while the cloud was unreachable was pushed later in its locally encrypted form, so the cloud copy could not be read. The push now sends the text.
- **Retries.** A write other than a save is no longer repeated after a timeout or a 500, 502 or 504, so an import or an extraction cannot run twice.
- **Scrubbing.** The scrubber knows more names for a secret (`credentials`, `cred`, `access_code`, password in German, French, Spanish, Portuguese, Dutch, Russian, Chinese and Japanese), full-width `:` and `=`, and GitLab and Hugging Face tokens. `save_session_summary` and `extract_memories` scrub the session text they pass along.
- **File modes.** On macOS and Linux the local database files are readable by your user only.

### Security Release: A Wider Guard, Scrubbed Uploads, a Text-Free Local Index (v3.34.0)

Upgrade if you run local or hybrid mode with the Claude Code hooks installed: the first fix below is a data-loss bug.

- **The stale-file sweep could delete your key and database.** The precompact hook removed every file in `~/.cogmemai` older than a day except the error log. That folder also holds `encryption.key` and `local.db`. It now removes only its own per-session files.
- **Guard.** The built-in rules catch the spellings they missed: `crontab -r`, a recursive delete that leaves a temp folder through `..`, `git -c ... push --force`, a download piped into `python3` or `/bin/bash`, and `kill $(pgrep ...)` on a shared worker. They also stop blocking safe commands such as `curl ... | python3 -m json.tool`.
- **Uploads are scrubbed.** Before the hooks send or log anything, API keys, tokens, passwords and private keys are replaced with a marker. Two new switches, `COGMEMAI_CAPTURE=off` and `COGMEMAI_INTENT_REVIEW=off`, turn the uploads off, and in local mode the hooks send nothing. See [Privacy & Security](#privacy--security).
- **Local search index.** In local and hybrid mode the search index kept a readable copy of every memory beside the encrypted one. It now records only which words occur in which memory. Existing databases are converted and cleaned the first time 3.34.0 opens them. A passphrase now gets a per-install salt, stored in `encryption.salt` beside the database: back it up with the database.
- **Dependencies.** The MCP SDK and the request parser behind remote mode are updated.

The guard, upload and index findings were reported privately.

### Smart Memory: Scope, Guard, Review and Self-Tuning, Said Up Front (v3.33.3)

No code change. CogmemAi stopped being only a memory several releases ago, and the package now says so in its first lines. Four things sit on top of the memory. **Scope**: a plain-English [intent](#intent) document per project that says what the work is for, what must always hold and what is out of bounds. **Guard**: the rules you saved are enforced before an action happens ([Guard](#guard), [Rule Packs](#rule-packs)). **Review**: finished work is checked against that intent. **Self-tuning**: recall adapts to what actually helps, verified facts outrank unverified ones, a correction retires the memory it replaces, and details you never use fade on their own.

### Voice Reads PDF (v3.33.1)

`voice learn` and `voice check` now read `.pdf` through pdf.js (loaded only when a PDF is opened): lines are rebuilt from glyph positions, hyphens at line ends are joined, and a paragraph break is a gap well above the page's line spacing or an indented first line. A scanned PDF with no text layer is reported as such rather than measured as empty. The package now requires Node 20 or newer.

### Voice: Every Ai Writes Like You (v3.33.0)

`npx cogmemai-mcp voice learn notes.md emails.txt paper.docx` reads writing you wrote yourself, measures it on your machine (sentence rhythm and how much it varies, paragraph length, how sentences open and close, every punctuation mark per thousand words, contractions, first and second person, vocabulary level, signature words, bullets and headings), sends the measurements and short excerpts to the MSGR gateway once, and stores what comes back as rule memories: one `voice_profile` rule that describes the voice in checkable terms and eight to twelve `voice_*` rules ("NEVER use a semicolon; the writer used none in 4,200 words", "ALWAYS open about one sentence in ten with a short transition"). Rules load into every session of every Ai connected to your memory, so Claude Code, Cursor, claude.ai, a companion or a support assistant all write in your voice from the next session on, with nothing else to configure. Global by default; `--project` learns a brand voice for one project instead. Then `cogmemai-mcp voice check draft.md` (or pipe text in with `-`) measures a draft the same way, reports where it drifts from your writing (marks you never use, sentences twice your length, no contractions where you contract, none of your frequent words), and has the review judge it against the voice document; it passes at the threshold with no violations, so it works as a gate before anything is sent or published. The `voice_check` tool does the same from inside the conversation, and the instructions tell an Ai to call it before handing back any draft longer than a paragraph. `voice show` prints the profile, its rules and the measurements; `--dry-run` shows exactly what would be sent. Reads `.txt`, `.md`, `.html`, `.docx` and (from 3.33.1) `.pdf`. This is for writing in your own voice on your own work; it is not a detector bypass and is never tested against one.

### Docs: One Answer on Keys in Local Mode (v3.32.4)

The README said in one place that local mode needs no key and in three others that it does. It does: a free key registers the install, and in local mode nothing you store leaves your machine. The environment table now says so, and the whole README reads without em dashes. No code change.

### The Safe Memory That Keeps Ai in Line (v3.32.3)

No code change. The package now says plainly what Guard and Review are for: the Ai you run should never be the one in the rogue-Ai headlines. Rules you save are enforced on shell commands before they run, through the Guard hooks. For any other action (a message, a purchase, a change) the Ai asks first with the `guard_check` tool and gets allow, ask or deny against the same rules. Finished work is reviewed against what you asked. See [Guard](#guard), [Rule Packs](#rule-packs) and [Intent](#intent).

### A Character Budget for Recall (v3.32.0)

Long memories are worth keeping, and expensive to load ten at a time: every tool result stays in the conversation and is read again on each later turn. `recall_memories` now takes an optional `max_chars`. With a budget, the best-ranked memories come back complete and the rest come back as 400-character snippets that keep their id, type, subject and score, each marked `truncated` with its real length. Nothing is hidden: call `recall_memories` again with the same query and `expand_ids: [..]` to read any of them in full, or pass `max_chars: 0` for everything. To make a budget the default for your own setup, set `COGMEMAI_RECALL_MAX_CHARS` (for example `8000`) in the server's `env`; a `max_chars` on the call always wins. Replayed over a real working day of twelve searches, a budget of 8000 cut recall output by 42 percent. Without a budget, results are exactly what they were before. Save responses are lighter too: the related-memory pointer on `save_memory` is now a 300-character preview with its id, and the full text is still returned whenever the similarity is high enough to suggest a merge.

### Sign In Instead of Pasting a Key, and Tool Annotations (v3.31.2)

The hosted endpoint `https://hifriendbot.com/mcp/` now speaks OAuth 2.1: an MCP client that supports it (claude.ai, Claude Desktop, Cursor and others) discovers the authorization server from the endpoint's 401, registers itself, sends you to a CogmemAi consent page to sign in, and gets a token with PKCE; API keys keep working exactly as before. Every tool now carries MCP annotations (title, readOnlyHint, destructiveHint, idempotentHint), so clients can label tools and decide what to confirm.

### Migrate: the Cloud Migration Playbook (v3.31.0)

`npx cogmemai-mcp migrate assess --target aws` (or `azure`, `gcp`) reads the repository and produces the migration in one run: an inventory (languages, frameworks, data stores, cloud SDKs, infrastructure as code, containers, CI, scheduled jobs, environment variable names, external hosts, secret-looking files; names and counts only, no file contents and never a secret value leave the machine), the migration scope document written as the project's intent (what moves, what stays, NEVER and MUST invariants, phases with a definition of done each, out of scope), and `MIGRATION.md` with the components table, phases, a ranked risk register, cost drivers and open questions. The plan and risks are stored as memories, and the `migrate` pack (16 process rules: inventory first, one workload at a time, lift then modernize, rehearsed rollback, data verified by counts and checksums, bulk syncs never delete without a dry run, secrets reissued and never exported, a single writer at cutover, source read-only thirty days before decommission) and the target cloud's pack are installed. Then, after each phase, `cogmemai-mcp migrate gate "<phase>"` reviews the work (commits, changed files, your notes, the planned steps) against the scope and passes at coverage 80 or more with no violations; every gate result is stored so the migration has a record. Three new cloud packs ship alongside: `aws` (20 rules), `azure` (18) and `gcp` (17), each in that cloud's own CLI shapes: no root or primitive roles, no long-lived keys, no admin ports or databases open to the internet, no public buckets, encryption and backups and deletion protection, detective controls and audit logs never disabled, org policies and SCPs as the floor, approved regions and data residency, budgets before the first workload, tags on everything. `cogmemai-mcp migrate inventory` prints the inventory alone, `--dry-run` shows what would be sent, `--no-rules` skips the packs, `--force` replaces an existing intent. The assessment runs through the MSGR gateway on your account's daily limit.

### Rule Packs: a Security Policy in One Command (v3.30.0)

`npx cogmemai-mcp rules install devsecops` installs 40 ready-made rules covering secrets, infrastructure as code, least privilege, network exposure, CI/CD gates, change control, containers and Kubernetes, data handling, logging and incident response, plus the rules an Ai agent on your infrastructure must obey. Each rule is an ordinary rule memory: its shell patterns stop commands before they run (`terraform destroy`, `--acl public-read`, `curl | bash`, `kubectl delete namespace`, a key pasted into `export`), and its plain words drive the judged `guard_check` and the end-of-turn review, so "copy the production dump to my laptop" is denied even though no shell pattern matches it. Add `--intent` to give the project a platform-and-security intent document when it has none, `--global` to apply the pack to every project, `--dry-run` to see what would be installed. Reinstalling skips rules already present, and `rules show devsecops` prints the whole pack before you commit to it. Rules are editable afterward like any memory. All forty rules, the intent document and a 90-second video of an agent being stopped are at [hifriendbot.com/devsecops](https://hifriendbot.com/devsecops/).

### The Review Works Outside Git (v3.29.0)

The end-of-turn review used to need a git repository, because it read `git diff`. Most folders people work in from a home directory are not repositories, and neither are most non-coders' projects. v3.29.0 reads this session's edit events instead (the PostToolUse hook already records every Edit and Write), builds the same diff shape from them, checks the added text for secrets, recalls remembered landmines for the touched files, and runs the intent check. Work on several projects from one folder is judged project by project: an edit under `~/NullJury` is reviewed against NullJury's intent when it has one, and the note is prefixed with that project id. Nothing changes inside a repository.

### Guard and Review for Everything, Not Only Code (v3.28.0)

Until now the guard judged shell commands and the intent review judged code diffs, because those were the hooks a coding tool gave us. v3.28.0 opens both to any Ai through two tools and two REST endpoints:

- `guard_check`: "may I do this?" Any action (a message about to be sent, a purchase, a change, a command) is judged against the rules this person has asked their Ai to keep, plus the NEVER and MUST lines of the project intent. A literal check runs on every tier; the judged check on the paid tiers. Returns allow, ask or deny with the rule that applies, and fails open.
- `review_work`: "did I do what was asked?" Pass a description, output, message or transcript of what was done and it is reviewed against the intent document, or against an intent passed inline. Same plain-English result as the code review: summary, covered, uncovered, violations, coverage.

A support assistant, a companion, a robot's task planner and a coding agent now share one memory that shapes what any model does: it remembers, it enforces, it reviews. The same calls are on the SDKs (`guardCheck` / `reviewWork`, `guard_check` / `review_work`) and on REST as `POST /cogmemai/guard-check` and `POST /cogmemai/intent-check` with a `work` field.

### CogmemAi Intent: You Read the Intent, Not the Code (v3.26.0)

Spec files that live in a repository are per-repo, per-tool, and they rot. v3.26.0 adds one plain-English intent document per project that lives with you instead: what the project is for, what must always hold, what was decided and why, and what is out of scope. Write it with `set_intent`, read it with `get_intent`. Every session loads it right after the rules, every replacement is versioned, and it follows you into every tool that talks to CogmemAi.

Then it does two things a spec file cannot. The sentences under **Invariants** are compiled into the same enforceable patterns as rule memories, so `NEVER run \`pkill -u www lsphp\`` in your intent denies that command before it runs, with no network call. And at the end of every turn the changes are judged against the document on the CogmemAi server and reported in plain English for someone who does not read code: what changed, whether the intent covers it, what conflicts with it, and what the intent does not mention yet. A covered change earns silence. `COGMEMAI_INTENT_VERBOSE=1` shows the summary on every judged turn. Every check is logged to `~/.cogmemai/intent-log.jsonl`, so precision is measured rather than assumed.

The judged check runs on the paid tiers; the free tier still gets the enforced invariants and every deterministic review. See [Intent](#intent) below.

### CogmemAi Guard: Your Memory Now Stops Your Ai From Repeating Mistakes (v3.24.0)

Memory that only advises is memory your Ai can ignore under pressure. v3.24.0 adds a guard that turns what your project remembers into enforcement.

A PreToolUse hook judges every shell command before it runs. Six built-in rules cover the operations with no good unattended use: rewriting or removing a whole crontab, destructive SQL against a live database, recursive deletes outside temp and build paths, force-pushing to a shared branch, piping a download into a shell, and killing shared server workers by name. The same rules are applied to what a command carries inside `ssh host "..."`, `bash -c "..."`, and a heredoc fed to a shell, because that payload runs on the far side exactly as written.

Then the part only a memory layer can do. Rule memories you save with `save_rule` become enforceable patterns. Write `NEVER run \`pkill -u www lsphp\`` in a rule and the next session denies that command, over ssh too, with the rule's own words as the reason. No code to edit. Add a `GUARD: <regex>` line to a rule for an exact pattern, or `GUARD: off` to keep a rule advisory.

A Stop hook reviews what actually changed at the end of each turn: credentials pasted into tracked source, version strings that disagree across release files, deleted files, large net deletions, a function now defined in two places, and remembered gotchas about the files that were touched. It reports; it never edits.

Every verdict is logged locally with secrets redacted, so precision is measured rather than assumed. Denials name the deliberate path forward, usually "run it yourself". The guard fails open on any error, and git remains the real undo. See [Guard](#guard) below.

v3.25.0 extends it past Claude Code: `guard shell-install` hooks every `bash -c` and `zsh -c` on the machine through `BASH_ENV`, so Cursor, Codex, Gemini CLI, and plain scripts get the same guard, the same remembered rules, and the same log.

### Loud Failures on Firewall Blocks (v3.20.0)

When a request to the CogmemAi backend is intercepted by an upstream firewall, CDN, or proxy, the response is HTML, not JSON. Earlier versions tried to JSON-parse it and threw a confusing `Unexpected token '<'` error, then silently retried the same blocked payload. v3.20.0 detects HTML responses, names the blocking layer when it can (NinjaFirewall, Cloudflare, ModSecurity), and surfaces a clear actionable error. Retryable 4xx responses with HTML bodies no longer trigger retry loops. The class of incident that can silently drop memory writes is now loud.

### Autonomous Memory: Your Ai Doesn't Decide Whether to Save Anymore (v3.15)

Every memory system has the same hidden failure mode: **the Ai has to choose to save, and under pressure it doesn't.** You can bake instructions into system prompts. You can nudge. But when your Ai is head-down on a coding task, it forgets to save, and the decisions you made two hours ago vanish when the context compacts.

CogmemAi v3.15 moves the decision out of the Ai's hands entirely. Your coding sessions are captured at the infrastructure level, decisions, file changes, bug fixes, and deployments land in memory without a single prompt. At session end, an intelligence pass distills them into structured memories: the right types, the right importance scores, the right scopes. Your Ai never sees this happen.

The result: a day of heavy coding produces 15 to 20 quality memories instead of 3. Future sessions pick up seamlessly. Your Ai stops re-litigating architectural choices you already made. **Stop reminding your Ai to remember. It just does.**

### Proactive Memory Recall (v3.12)

CogmemAi now **thinks before it speaks**. Before your Ai assistant suggests any action, approach, or recommendation, CogmemAi checks its memory first, automatically, on every topic.

- **`preflight` tool**: A fast, lightweight recall designed to be called before every suggestion. Your assistant checks what it already knows about a topic before opening its mouth. "Let's try approach X" → first checks if X was already tried, rejected, or completed. Sub-200ms, near-zero cost.
- **Prior context surfacing**: Every time a memory is saved, CogmemAi automatically searches for related prior memories across all topics, people, companies, technical approaches, features, everything, and surfaces them in the response. Your assistant never suggests something redundant.
- **Smart recall hooks**: In Claude Code, CogmemAi reads every user message and automatically injects relevant memories before the assistant responds. No manual recall needed, context arrives before the assistant starts thinking.
- **Upgraded recall engine**: Higher-dimensional semantic understanding, balanced reranking, keyword-expanded search, dual-path memory storage for more reliable retrieval, and adaptive search that expands automatically when initial results are low confidence.

The result: your Ai assistant stops suggesting things you've already tried, people you've already contacted, and approaches you've already rejected. Your brain is no longer the safety net for what your tools should already know.

### Wisdom Engine: Auto-Extracted Principles (v3.10)

CogmemAi now automatically detects patterns across your memories and extracts **factual principles**. While skills tell your Ai HOW to behave ("always use Zustand"), principles tell it what's TRUE about your project ("this codebase never validates inputs at service boundaries"). Principles are extracted from clusters of 5+ related memories, scored by confidence, and injected into every session. Use `extract_principles` to trigger manually or let it happen automatically.

### Remote MCP: Zero Install (v3.9)

CogmemAi now supports **Streamable HTTP transport**, connect from any MCP client without installing anything. No npm, no config files, no Node.js required. Just point your client to `https://hifriendbot.com/mcp/` with your API key and start using persistent memory immediately. Same 35 tools, same Intelligence Engine, same benchmark-topping accuracy, zero setup friction.

### Quantum-Safe Encryption (v3.7)

CogmemAi is the **first quantum-safe Ai memory system.** The content of every memory is encrypted at rest with quantum-resistant encryption, both in cloud mode and local mode. In local and hybrid mode a memory's subject, category and tags are stored unencrypted so they can be listed and filtered, and the local search index records which words occur in which memory (never the text or the order of the words). Your data is protected against today's threats and tomorrow's quantum computers. Encryption is automatic, zero-config, and enabled by default. No setup required.

### Choose Your Storage Mode (v3.6)

CogmemAi now runs three ways, pick the one that fits your workflow:

| | Cloud (default) | Local | Hybrid |
|---|---|---|---|
| **Best for** | Full intelligence, team collaboration, cross-device portability | Zero-config start, offline-only environments | Local speed + cloud brains, travel/unreliable networks |
| **Setup** | `npx cogmemai-mcp setup` (choose Cloud) | `npx cogmemai-mcp setup` (choose Local) | `npx cogmemai-mcp setup` (choose Hybrid) |
| **API key needed** | Yes (free) | Yes (free), like a license key, your data stays local | Yes (free) |
| **Search** | Semantic (by meaning) | Full-text search (FTS5) | Semantic with local fallback |
| **Intelligence Engine** | Full, auto-linking, contradiction detection, memory decay, auto-skills, query synthesis | FTS5 search + CRUD, data stays on your machine | Full, with offline resilience |
| **Team collaboration** | Yes | No | Yes |
| **Cross-device sync** | Automatic | No, data stays on your machine | Automatic with local cache |
| **Offline support** | Requires internet | Full offline | Falls back to local when offline |
| **Encryption** | Quantum-safe (server) | Quantum-safe (local) | Quantum-safe (both) |

**Cloud mode is the recommended experience.** It gives you the full Intelligence Engine, semantic search that finds memories by meaning, auto-linking knowledge graph, contradiction detection, self-improving recall, auto-skills, query synthesis, and team collaboration. Everything that makes CogmemAi more than just a database.

**Local mode keeps your data on your machine.** A free API key is required for registration (like a software license key), but all your data stays local. Full-text search (FTS5) provides quality recall. Works offline after initial setup. When you're ready for semantic search and the full Intelligence Engine, upgrading to cloud takes one command.

**Hybrid mode is for developers who travel or work on unreliable networks.** Saves to both local and cloud simultaneously. Reads from cloud when available, falls back to local when offline. When the cloud is unreachable, a save is kept locally and pushed once the connection returns. The push sends the text of the memory. A memory this install cannot decrypt, for example one saved under a different passphrase, is not sent and stays queued locally.

### Intelligence Engine + Auto-Skills (v3.5)

CogmemAi now gets smarter every time you use it. The Intelligence Engine is a self-improving memory system that learns what matters, connects related knowledge automatically, and synthesizes answers from your entire memory. Auto-Skills takes it further, CogmemAi doesn't just remember, it **learns how to behave**.

### Auto-Skills (Closed-Loop Learning)

- **Behavioral skills**: CogmemAi automatically synthesizes your corrections, preferences, and patterns into behavioral directives that tell your Ai assistant HOW to work, not just what to know
- **Closed learning loop**: correct your assistant once, and CogmemAi detects the pattern. After enough evidence accumulates, it generates a skill that prevents the mistake from ever happening again
- **Confidence tracking**: each skill has a confidence score that rises when it works and drops when it doesn't. Low-confidence skills are automatically retired
- **Self-evaluation**: skills periodically review themselves against new evidence and adapt, strengthen, or retire as your practices evolve

### Intelligence Engine: Among the Top Published Scores on LongMemEval

CogmemAi scores **95.1% on [LongMemEval](https://github.com/xiaowu0162/LongMemEval)** (97 of 102 questions, April 2026), among the top published scores, and **91% accuracy on [LoCoMo](https://github.com/snap-research/locomo)** with a 100% retrieval hit rate, above human performance (87.9%). CogmemAi finds the right memories when you need them.

- **Precision reranking**: every recall runs a second-pass reranker that re-scores candidates for precision, balanced with the initial ranking signal to surface the most relevant memory first
- **Self-improving recall**: memories that consistently help you rank higher over time; memories you never use fade naturally. Your recall quality improves automatically with every session
- **Trust-weighted recall**: facts marked verified outrank unverified ones, and a saved correction retires the memory it replaces, so a corrected belief never competes with the original
- **Auto-linking knowledge graph**: related memories are automatically connected when you save them. Your knowledge builds into a web of relationships, not a flat list
- **Contradiction detection**: when recalled memories conflict with each other, CogmemAi flags the contradiction so you catch stale or outdated information before it causes problems
- **Context-aware ranking**: tell CogmemAi what you're doing (debugging, planning, reviewing) and it boosts the right types of memories. Debugging? Bug reports and patterns surface first. Planning? Architecture decisions lead
- **Query synthesis**: ask a question and get one coherent answer synthesized from all your relevant memories, not just a list of matches. Like asking a teammate who's read everything
- **Cross-project intelligence**: patterns that appear across 3+ projects are automatically promoted to global scope. Your best practices follow you everywhere without manual effort
- **Proactive insights**: at session start, CogmemAi tells you what you should know before you ask. Stale critical memories, duplicate subjects that need merging, patterns ready for promotion

### Also in v3

- **Memory health score**: 0-100 score with actionable factors
- **Session replay**: pick up exactly where you left off with automatic session summaries
- **Self-tuning memory**: importance adjusts based on real usage; stale memories auto-archive
- **Auto-ingest README**: learn from your README on new projects instantly
- **Smart recall**: relevant memories surface automatically as you switch topics
- **Auto-learning**: CogmemAi learns from your sessions automatically
- **Task tracking**: persistent tasks with status and priority
- **Correction learning**: teach your assistant to avoid repeated mistakes
- **Session reminders**: nudges that surface at the start of your next session
- **Mandatory rules**: define absolute requirements ("NEVER do X", "ALWAYS do Y") that surface in every session, bypassing all scoring and decay
- **Autonomous memory**: captures work even when your Ai skips saves
- **42 tools**: the most complete memory toolkit for any Ai system, including guard, review and voice calls any Ai can make

## Quick Start

### Option 1: Remote (Zero Install)

Connect directly, no npm, no setup, no config files. Just add the remote endpoint to your MCP client with your API key:

**Endpoint:** `https://hifriendbot.com/mcp/`
**Auth:** Bearer token (your `cm_` API key)

Get your free API key at [hifriendbot.com/developer](https://hifriendbot.com/developer/).

Works with any MCP client that supports Streamable HTTP transport (Claude Desktop, Cursor, and more).

### Option 2: Local Install

```bash
npx cogmemai-mcp setup
```

The setup wizard walks you through three choices: **Cloud** (recommended, full Ai intelligence), **Local** (data stays on your machine), or **Hybrid** (both). Pick your mode, enter your API key if needed, and you're ready in under 60 seconds.

Don't have an API key yet? Get one free at [hifriendbot.com/developer](https://hifriendbot.com/developer/). Every mode needs a free key, including Local mode, where it works like a license key: your memories stay in a database on your machine and the Claude Code hooks send nothing to CogmemAi. Commands you run yourself that need the server (`migrate`, `voice`, `rules install`, `guard sync`) still contact it.

## The Problem

Every time you start a new session, you lose context. You re-explain your tech stack, your architecture decisions, your coding preferences. Built-in memory in tools like Claude Code is a flat file with no search, no structure, and no intelligence.

CogmemAi gives your Ai assistant a real memory system:

- **Semantic search**: finds relevant memories by meaning, not keywords
- **Ai-powered extraction**: automatically identifies facts worth remembering from your conversations
- **Smart deduplication**: detects duplicate and conflicting memories automatically
- **Privacy controls**: auto-detects API keys, tokens, and secrets before storing
- **Document ingestion**: feed in READMEs and docs to instantly build project context
- **Project scoping**: memories tied to specific repos, plus global preferences that follow you everywhere
- **Smart context**: intelligently ranked for maximum relevance to your current work
- **Autonomous memory capture**: saves knowledge even when your Ai forgets to call save. Decisions, file changes, and fixes land in memory without prompting
- **Compaction recovery**: survives Claude Code context compaction automatically
- **Token-efficient**: compact context loading that won't bloat your conversation
- **Zero setup**: no databases, no Docker, no Python, no vector stores

## Why Cloud Is the Recommended Mode

CogmemAi offers three storage modes, but cloud is where the magic happens. The Intelligence Engine, semantic search, auto-linking knowledge graph, contradiction detection, self-improving recall, auto-skills, and query synthesis, runs server-side. In cloud mode, your MCP server is a thin HTTP client with **zero local databases, zero RAM issues, zero maintenance.** All memories are encrypted at rest, so your data is just as secure as local storage, with cross-device portability and team features on top.

**Your memory follows you everywhere.** Memories created in Claude Code are instantly available in Cursor, Windsurf, Cline, and any MCP-compatible tool. Switch between Opus, Sonnet, Haiku, or any model your editor supports, your memories persist regardless. New laptop? New OS? Log in and your full project knowledge is waiting. A local SQLite file dies with your machine. Cloud memory is permanent.

**The privacy argument is a myth.** Some memory tools market "local-first" as a privacy advantage. But think about what happens next: every memory your Ai reads gets sent to the model provider (Anthropic, OpenAI, Google) as part of the prompt. Your data leaves your machine at inference time no matter where it's stored. A local SQLite file doesn't protect your memories, it just makes them harder to search, slower to access, and impossible to share. CogmemAi encrypts at rest, transmits over HTTPS, and adds intelligence that local storage simply can't match.

**Teams and collaboration.** Cloud memory is the only way to share project knowledge across teammates. When one developer saves an architecture decision or documents a bug fix, every team member's Ai assistant knows about it instantly. No syncing, no merge conflicts, no stale local databases. Whether it's two developers or twenty, everyone's assistant has the same up-to-date context. This is impossible with local-only memory solutions.

## Compaction Recovery

When your Ai assistant compacts your context, conversation history gets compressed and context is lost. CogmemAi handles this automatically, your context is preserved before compaction and seamlessly restored afterward. No re-explaining, no manual prompting.

The `npx cogmemai-mcp setup` command configures everything automatically.

## Skill

CogmemAi includes a [Claude Skill](https://github.com/hifriendbot/cogmemai-mcp/tree/main/skill/cogmemai-memory) that teaches Claude best practices for memory management, when to save, importance scoring, memory types, and session workflows.

**Claude Code:**
```
/skill install https://github.com/hifriendbot/cogmemai-mcp/tree/main/skill/cogmemai-memory
```

**Claude.ai:** Upload the `skill/cogmemai-memory` folder in Settings > Skills.


## CLI Commands

```bash
npx cogmemai-mcp setup          # Interactive setup wizard
npx cogmemai-mcp setup <key>    # Setup with API key (cm_ followed by letters and digits; anything else is refused)
npx cogmemai-mcp verify         # Test connection and show usage
npx cogmemai-mcp --version      # Show installed version
npx cogmemai-mcp help           # Show all commands
npx cogmemai-mcp guard status   # Cached rules for this project and verdict counts
npx cogmemai-mcp guard sync     # Refresh remembered rules from CogmemAi
npx cogmemai-mcp guard test "<command>"   # Judge a command without running it
npx cogmemai-mcp guard log [n]  # Show the last n verdicts
npx cogmemai-mcp guard install  # Add the guard hooks to an existing setup
npx cogmemai-mcp guard shell-install   # Guard bash -c / zsh -c from any tool, not just Claude Code
npx cogmemai-mcp guard shell-remove    # Undo shell-install
npx cogmemai-mcp rules list            # Rule packs you can install (v3.30+)
npx cogmemai-mcp rules show devsecops  # Read a pack before installing it
npx cogmemai-mcp rules install devsecops [--global] [--intent] [--dry-run]
npx cogmemai-mcp profile show coding   # Read a starter profile (v3.35+)
npx cogmemai-mcp profile use coding [--intent] [--dry-run]   # Add it to the project in this folder
npx cogmemai-mcp profile test questions.json [--min 80] [--json]   # Does recall find the answers you expect?
npx cogmemai-mcp voice learn <files...> [--name "..."] [--project] [--dry-run]   # Learn your writing voice (v3.33+)
npx cogmemai-mcp voice check <file|->  [--min 80] [--project]   # Does this draft sound like you?
npx cogmemai-mcp voice show            # The profile, its rules and the measurements
```

## Guard

CogmemAi Guard is two Claude Code hooks, installed by `setup` (or by `guard install` on an existing setup). Both fail open: any error, any unparseable input, and the command runs untouched. Neither calls a language model.

**Before a command runs** (`PreToolUse` on Bash), the guard judges the command against six built-in rules and the rules this project remembers. A denial is not a refusal to let something happen; it is a refusal to do it unattended, and every denial says how to proceed deliberately.

| Built-in rule | Why it exists |
|---|---|
| Rewriting or removing a whole crontab (a pipeline into `crontab -`, `crontab -r`) | silently destroys scheduled jobs |
| `DELETE`, `DROP`, `TRUNCATE`, `UPDATE` sent to a live database client | a scoped `DELETE` is not proof of safety |
| Recursive delete outside temp, build, and dependency paths | unrecoverable by definition |
| Force-push to main, master, or prod | overwrites commits that exist only on the remote |
| Piping a downloaded script into a shell | runs code nobody has read |
| `pkill` or `killall` of shared server workers by name | aborts every in-flight request on a shared host |

Quoted strings and heredoc bodies are stripped before the rules run, so writing a dangerous command into a notes file is not the same as running it: `cat > deploy.sh <<'EOF'` and `cat <<'EOF' > notes.md` only write a file. A command handed to a shell is judged as if typed directly. That covers the quoted string after `ssh host`, after `eval`, and after `-c` for sh, bash, zsh, dash, ksh and ash (also `bash.exe`, with options such as `--login` or `-euo pipefail` in front, and with the string written as `"..."`, `'...'`, `$'...'` or `$"..."`). It also covers a heredoc whose own line feeds ssh or a shell (`bash <<'EOF'`, `cat <<'EOF' | bash`), on any line of the command.

**Rules from memory.** Rule memories (`save_rule`, or any memory with type `rule`) are compiled into patterns and cached locally at session start, so the pre-check needs no network. Two sources:

- A line reading `GUARD: <regex>` is used as written, case-insensitive. `GUARD: off` keeps a rule advisory only.
- A backticked command that follows NEVER, DO NOT, or MUST NOT in the same sentence, when it is shaped like a command (a command name plus at least one argument, no placeholders). `NEVER run \`pkill -u www lsphp\`` is enough.

A remembered rule reads a quoted single word as the word, so `npm "publish"` and `npm 'pub'lish` match a rule about `npm publish`. A longer quoted string is still data.

A `GUARD:` pattern that is not a valid regex is not enforced, and `guard sync` names the rule it belongs to. A pattern that takes too long on a command is skipped for that command only: the other rules still apply, and the skipped rule is named in the `rule_faults` field of the verdict line and in `~/.cogmemai/errors.log`.

When a remembered rule fires, the reason quotes the rule and names it, and the way forward is to run the command yourself or delete the rule with `delete_rule`.

**After a turn** (`Stop`), the guard reviews the working tree: possible secrets added to tracked source, version strings that disagree across release files, deleted files, large net deletions, a function newly defined in more than one place, and remembered gotchas that name the project or a touched file. Silence is the correct output for a clean turn.

**The log.** Every verdict, including silent allows, is appended to `~/.cogmemai/guard-verdicts.jsonl` (override with `COGMEMAI_GUARD_LOG`) with the decision, the rule, a redacted copy of the command, the session, and the working directory. `guard status` summarizes it.

**Every tool, not just Claude Code (v3.25.0).** Cursor, Codex, Gemini CLI, Cline, and plain scripts all end up running `bash -c "<command>"`, and non-interactive bash sources the file named in `BASH_ENV` before it runs anything, with the full command in `BASH_EXECUTION_STRING`. `cogmemai-mcp guard shell-install` writes that file and points `BASH_ENV` at it, so every such shell hands its command to the same engine, the same rule cache, and the same log, and exits with status 2 and the reason on stderr when denied. zsh is judged through `ZSH_EXECUTION_STRING` when `~/.zshenv` sources the same file. `guard shell-install` adds its lines to `~/.zshenv` only if that file already exists. On an account without one, run `touch ~/.zshenv` and then `guard shell-install` again. Set `COGMEMAI_GUARD_OFF=1` to switch the adapter off for a process; child processes inherit the variable, so everything started from that process is unjudged too. `guard shell-remove` undoes the install. Not covered: `sh -c` on any system (dash does not read `BASH_ENV`, and bash started as `sh` ignores it), a shell started without `BASH_ENV` in its environment, a top-level bash whose standard input is a socket (bash takes itself for a remote shell there and reads `~/.bashrc` in place of `BASH_ENV`, so it is judged only if your `~/.bashrc` reaches the lines the installer added), the body of a script file (only the `-c` string is judged), and commands put together when they run, such as a command name held in a variable (`R=rm; $R -rf dir`) or words joined with `$IFS`.

**What it is not.** It is not a sandbox and not a substitute for git, backups, or review. A blanket `Bash` entry in `permissions.allow` makes an "ask" verdict inert, which is why the guard denies rather than asks.

**For every other Ai (v3.28.0).** Hooks are how a coding tool asks. Anything else asks with one call: the `guard_check` tool (or `POST /cogmemai/guard-check`, or `guardCheck` in the SDKs) takes a proposed action in plain words or as the exact command or message, plus an optional `kind` (command, action, message, other) and `context`, and answers `allow`, `ask` or `deny` with the rule that applies. Two passes: a literal pass on every tier (a fragment a rule quotes that appears verbatim in the action), and a judged pass on the paid tiers against every rule memory and the NEVER and MUST lines of the project intent. The stricter verdict wins, and it fails open: an error is an allow marked `judged: false`. A support assistant about to send a message, an agent about to spend, a robot about to move, all judged by the same words you saved once.

## Rule Packs

A rule pack is a set of rules written to be installed together. The first pack, `devsecops`, holds 40 rules for teams running Ai agents on cloud infrastructure: secrets (never committed, printed or put on a command line; rotated on exposure), infrastructure as code (plan, review, apply from CI; no console changes, no destroy, no state surgery), least privilege (no admin or wildcard policies, no long-lived keys, agents get their own scoped identity), nothing public by accident (buckets, snapshots, security groups), CI/CD gates that block merges, change control (reviewed pull requests, dated backups and rollbacks, freeze windows), supply chain (no piped installers, pinned versions), containers and Kubernetes (no privileged, no cluster-admin, no destructive kubectl against production), data (encrypted, never copied to laptops or agents, destructive SQL only through migrations), logging (central, immutable, never disabled, never holding secrets), incident response (declare early, contain then preserve evidence, blameless postmortem, regulatory clock), and one rule for the agents themselves: guard_check before, review_work after, never approve or merge your own work.

Every rule carries explicit `GUARD:` patterns where a shell shape exists, so the pre-run guard enforces them with no model call, and `GUARD: off` where only prose applies, so nothing is guessed. Install with `npx cogmemai-mcp rules install devsecops`, read first with `rules show devsecops`, scope to all projects with `--global`, and add `--intent` to install the matching intent document (purpose, nine invariants, out of scope, definition of done) when the project has none. The pack is a starting point: edit, delete or add rules afterward the same way as any memory.

Five packs ship today: `devsecops` (40 rules), `aws` (20), `azure` (18), `gcp` (17) and `migrate` (16). `cogmemai-mcp rules list` shows them. The cloud packs enforce each provider's own CLI shapes (`aws iam create-access-key`, `az role assignment create --role Owner`, `gcloud projects add-iam-policy-binding --role roles/owner`, world-open security group, NSG and firewall rules, public buckets, public databases, disabled audit logging, deleted budgets and backups) and the migrate pack enforces the process of moving workloads. Install the target cloud's pack plus migrate by hand, or let `migrate assess` do it.

## Profiles

A profile is a small set of rules for one kind of work, a starting point for what your Ai should remember. One ships today: `coding`, with eight rules.

```bash
npx cogmemai-mcp profile list
npx cogmemai-mcp profile show coding            # read the rules first
npx cogmemai-mcp profile use coding --dry-run   # see what would be added
npx cogmemai-mcp profile use coding             # add them to the project in this folder
npx cogmemai-mcp profile test questions.json    # test recall with your own questions
```

`use` saves the rules as ordinary rule memories, so every new session in that project loads them, and you can edit or delete them one by one. Rules that are already there are skipped. `--intent` also adds a short [intent](#intent) document when the project has none. Profiles need cloud or hybrid mode.

Where the [guard](#guard) is installed, two of the rules are also checked on shell commands before they run. One stops a commit that skips its checks (`--no-verify`). The other stops a `git add` or `git commit` command that names a real `.env` file: `.env`, `.env.local`, or one for a live environment such as `.env.production`. `.env.example` stays allowed. It does not see a file that `git add .` picks up, so keep `.env` in `.gitignore`. If your project commits `.env.production` on purpose, edit or delete the rule `coding_secrets_stay_out`.

To undo, delete the rules whose names start with `coding_`, with the `delete_rule` tool or on the dashboard. Deleted rules stay in the trash for 30 days, and `restore_memory` brings them back. An intent document added with `--intent` stays until you change it with `set_intent` or remove it with `delete_memory`. When the same rule is in three or more projects, the server makes it global, so it then applies to every project.

### Recall test

Write down questions whose answers should be in memory, and what the right memory contains:

```json
[
  { "question": "Why did we choose this database?", "expect": "row level security" },
  { "question": "What broke the last deploy?", "expect": ["missing index", "lock timeout"] },
  { "question": "How do we name migrations?", "expect_id": 12345 }
]
```

`expect` is a phrase, or a list where any one counts. `expect_id` is the id of the memory. The test asks each question as a normal recall for the current project and reports how many were found first, how many were in the top 5, and which ones were missed. Run it again with the same questions and it shows what changed. `--min 80` exits with status 1 when fewer than 80 percent are in the top 5, `--json` prints one JSON object, and `profile test --example` prints a sample file.

A file holds up to 100 questions, and each question uses one recall from your plan's monthly allowance. The server also limits requests per minute. When a long test reaches that limit it waits about a minute and goes on; with `--json` it waits without a message. Other CogmemAi sessions on your network can share that limit. Only scores, a hash of the questions and pass or fail per question are kept in `~/.cogmemai`, never the text of the questions. The test measures recall. Memories shared by a team are not counted.

### Never-store list

The account owner can keep a list of words and phrases on the [dashboard](https://hifriendbot.com/developer/); it cannot be read or changed with an API key. CogmemAi will not save a new cloud memory that contains one of them as whole words, but it does not remove memories that are already saved, and it does not cover a local database (hybrid mode keeps the copy on your computer). It does not cover Wearables, Cat, identity projects, Unforget, Sam or Back Of Photo, and session summaries are still saved with the words taken out. The list decides what is saved, not what is sent: session text still goes to the server to be read for memories.

## Migrate

`cogmemai-mcp migrate assess --target aws|azure|gcp [--path DIR] [--out FILE] [--model ID] [--force] [--no-rules] [--dry-run]` inventories the repository, writes the migration scope as the project intent, stores the plan, risks and cost drivers as memories, writes `MIGRATION.md`, and installs the `migrate` and target cloud packs. `cogmemai-mcp migrate gate "<phase>" [--notes "..."] [--since REF]` reviews a phase against the scope and passes at coverage 80 or more with no violations; `migrate status` lists the assessment, gates and risks on record. `--since` takes any git revision (a tag, a branch, a commit id, `HEAD~3`, `main@{2 days ago}`) and is handed to git as a single argument; a value that starts with a dash is refused. The inventory sends names and counts only (dependency names, environment variable names, hostnames, file names of secret-looking files), never file contents or values. The assessment and the gate are judged calls and run on the paid tiers; the inventory and the packs work on every tier.

## Voice

Most writing an Ai hands back sounds like the model, not like the person who asked. CogmemAi Voice (v3.33.0) fixes that at the memory layer, where it holds for every tool at once.

**Learn it.** `cogmemai-mcp voice learn <files...>` takes writing you wrote yourself: notes, emails, posts, papers, in `.txt`, `.md`, `.html`, `.docx` or `.pdf` (a scanned PDF with no text layer needs OCR first). It needs at least 300 words and does much better with 1,500 or more. Everything is measured on your machine: sentence length and its spread, short and long sentence shares, paragraph length, the first word of every sentence and how often a transition opens one, every punctuation mark per thousand words (semicolons, colons, em and en dashes, parentheses, exclamation and question marks, quotes, ellipses), contractions, first and second person, numbers, adverbs, capitals, average word length and long-word share, type-token ratio, signature words that are not function words, and bullets, headings and bold. The measurements and a few short excerpts go to the MSGR gateway once (`--dry-run` prints exactly what would be sent), and the reply is stored as rule memories: a `voice_profile` rule describing the voice in checkable terms, eight to twelve `voice_*` rules, and a `voice_metrics` memory with the numbers. Learning again replaces the earlier set (moved to the trash, not deleted). Global by default, because a person's voice applies everywhere; `--project` learns a brand voice for one project, so a client site and your own writing do not mix. `--name "Scott"` puts the person's name in the rules.

**Use it.** Nothing more to do. Rules load first in every session of every connected Ai, and the profile rule tells the Ai to write in that voice and to check longer drafts with `voice_check` before handing them back.

**Check it.** `cogmemai-mcp voice check draft.md` (or `-` for stdin) measures the draft the same way and reports drift in plain words: "uses 5 semicolons; the writer uses none", "sentences average 26 words; the writer averages 10", "no contractions; the writer uses about 60 per 1,000 words", "none of the writer's frequent words appear". Then the review judges the draft against the voice document (the description plus the rules, passed inline, so no project intent is needed) and returns coverage and violations. A draft passes at the threshold (`--min`, default 80) on both with no violations; the exit code is 1 when it fails, so it works in a script or a pre-send gate. The drift check runs on every tier; the judged review runs on the paid tiers. The `voice_check` tool is the same check from inside a conversation.

**What it is not.** It is not a detector bypass and is never measured against one. It is for writing in your own voice, or your brand's, on your own work, and the output is still a draft you read before you send it.

## Intent

CogmemAi Intent (v3.26.0) is one plain-English document per project, kept by CogmemAi rather than in the repository. It is the owner's source of truth, written for a reader who may never open the code.

**Write it** with the `set_intent` tool (or ask your assistant to draft it and approve the words). Four sections work well:

```markdown
# my-shop

## Purpose
A checkout for a small shop. Customers pay by card and get an email receipt.

## Invariants
- NEVER charge a card before the address is validated.
- NEVER run `pkill -u www lsphp` on the shared host.
- Every email goes through the queue, never sent inline.

## Decisions
- Tax is computed after discounts because the accountant said so.

## Out of scope
- Subscriptions.
```

**Every session loads it** right after the mandatory rules, above the truncation cut, so it is always in front of the assistant. `get_intent` returns the full text; `cogmemai-mcp guard intent` prints the cached copy; every replacement keeps the previous text as a version.

**Invariants are enforced.** The sentences under a heading that reads like Invariants, Rules, Must, Never, or Always are compiled exactly like rule memories: a backticked command after NEVER or MUST NOT becomes a pattern the PreToolUse guard denies, and `GUARD: <regex>` lines work too. No network on that path; the cache is refreshed at session start and by `guard sync`.

**Every turn is checked.** At Stop, the turn's diff (unstaged, staged, and the head of new files, capped at 16,000 characters so it judges within the hook's budget) is sent to the CogmemAi server and judged against the intent there, so the hook itself still never calls a model. The result comes back as a few lines for a person:

```
CogmemAi Guard reviewed this turn:
  - Intent check: Charges the card as soon as the form is submitted.
  - Conflicts with your intent ("NEVER charge a card before the address is validated."): The charge now happens before validation.
  - Not in your intent yet: Stores the card number for later. Say "add that to the intent" to record it, or ask for it to be reverted.
```

A change the intent already covers earns silence. Set `COGMEMAI_INTENT_VERBOSE=1` to see the one-line summary on every judged turn instead. Nothing is ever blocked or edited by the review; it reports, and you decide.

**The scoreboard (v3.27.0).** Every check is appended to `~/.cogmemai/intent-log.jsonl` with the project, the diff size, the time taken, how many conflicts and gaps were found, and the exact lines shown. Three commands turn that into a verdict on the feature itself:

```
cogmemai-mcp guard intent-status            availability, latency, how often it spoke, precision, closed loops
cogmemai-mcp guard intent-log [n]           the last n notes, numbered, with their grades
cogmemai-mcp guard intent-grade [#] right|wrong [why]   grade a note (default: the latest)
```

Precision, right divided by graded, is the number that decides whether the review earns its place; the target is nine of ten. A "closed loop" is a gap note followed within the hour by an intent update in the same project, which is the owner saying "add that to the intent" and the feature doing its job.

**Any work, not only diffs (v3.28.0).** The `review_work` tool (or `POST /cogmemai/intent-check` with a `work` field, or `reviewWork` in the SDKs) reviews a description, an output, a message or a whole transcript against the intent, with the same result shape: summary, covered, uncovered, violations, coverage. Pass `intent` inline when the project has no stored document, for an assistant judging one conversation or a robot checking one task.

**Outside git (v3.29.0).** When the folder is not a repository, the review reads the session's edit-event log instead of `git diff`, so it works from any cwd, and edits inside a sub-folder that is its own project are judged against that project's intent.

**Tiers.** The judged check runs on the paid tiers, because each one is a model request. The free tier gets the enforced invariants, the context injection, and every deterministic review. Local-only storage mode has no intent document, since the judgment needs the server.

## Manual Setup

If you prefer to configure manually instead of using `npx cogmemai-mcp setup`:

**Option A, Per project** (add `.mcp.json` to your project root):

```json
{
  "mcpServers": {
    "cogmemai": {
      "command": "cogmemai-mcp",
      "env": {
        "COGMEMAI_API_KEY": "cm_your_api_key_here"
      }
    }
  }
}
```

For local mode (free API key required for registration, data stays local):
```json
{
  "mcpServers": {
    "cogmemai": {
      "command": "cogmemai-mcp",
      "env": {
        "COGMEMAI_MODE": "local",
        "COGMEMAI_API_KEY": "cm_your_api_key_here"
      }
    }
  }
}
```

**Option B, Global** (available in every project):

```bash
# Cloud (default)
claude mcp add cogmemai cogmemai-mcp -e COGMEMAI_API_KEY=cm_your_api_key_here --scope user

# Local (free API key required, data stays local)
claude mcp add cogmemai cogmemai-mcp -e COGMEMAI_API_KEY=cm_your_api_key_here -e COGMEMAI_MODE=local --scope user

# Hybrid (both)
claude mcp add cogmemai cogmemai-mcp -e COGMEMAI_API_KEY=cm_your_api_key_here -e COGMEMAI_MODE=hybrid --scope user
```

## Works With

### Claude Code (Recommended)

Automatic setup:
```bash
npx cogmemai-mcp setup
```

**See your memory: AI Total Recall.** A free Claude Code mod that shows what the Ai recalled, learned and is bound by, live, in a pane beside your work, with zero-token memory search and readable cards in place of raw JSON. One line inside Claude Code:
```
/plugin install aitotalrecall --marketplace hifriendbot/aitotalrecall
```
Site and demo: https://aitotalrecall.com. Source: https://github.com/hifriendbot/aitotalrecall.

### Cursor

Add to `~/.cursor/mcp.json`:
```json
{
  "mcpServers": {
    "cogmemai": {
      "command": "npx",
      "args": ["-y", "cogmemai-mcp"],
      "env": { "COGMEMAI_API_KEY": "cm_your_api_key_here" }
    }
  }
}
```

### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:
```json
{
  "mcpServers": {
    "cogmemai": {
      "command": "npx",
      "args": ["-y", "cogmemai-mcp"],
      "env": { "COGMEMAI_API_KEY": "cm_your_api_key_here" }
    }
  }
}
```

### Cline (VS Code)

Open VS Code Settings > Cline > MCP Servers, add:
```json
{
  "cogmemai": {
    "command": "npx",
    "args": ["-y", "cogmemai-mcp"],
    "env": { "COGMEMAI_API_KEY": "cm_your_api_key_here" }
  }
}
```

### Continue

Add to `~/.continue/config.yaml`:
```yaml
mcpServers:
  - name: cogmemai
    command: npx
    args: ["-y", "cogmemai-mcp"]
    env:
      COGMEMAI_API_KEY: cm_your_api_key_here
```

### CogmemUI

[CogmemUI](https://hifriendbot.com/cogmemui/) is a free multi-model Ai workspace with built-in CogmemAi memory. Add your CogmemAi API key in **Settings > API Keys** and your memory is instantly available. CogmemUI also supports connecting any MCP-compatible tool server via **Settings > MCP Servers**, add endpoints, auto-discover tools, and use them in chat.

Get your free API key at [hifriendbot.com/developer](https://hifriendbot.com/developer/).

## Tools

CogmemAi provides 42 tools that your Ai assistant uses automatically:

| Tool | Description |
|------|-------------|
| `preflight` | **Proactive recall.** Fast recall to check prior context before making any suggestion |
| `save_memory` | Store a fact explicitly (architecture decision, preference, etc.) |
| `recall_memories` | Search memories using natural language (semantic search) |
| `extract_memories` | Ai extracts facts from a conversation exchange automatically |
| `get_project_context` | Load top memories at session start (with smart ranking, health score, and session replay) |
| `list_memories` | Browse memories with filters (paginated, with untyped filter) |
| `update_memory` | Update content, importance, scope, type, category, subject, and tags |
| `delete_memory` | Permanently delete a memory |
| `bulk_delete` | Delete up to 100 memories at once |
| `bulk_update` | Update up to 50 memories at once (content, type, category, tags, etc.) |
| `get_usage` | Check your usage stats and tier info |
| `export_memories` | Export all memories as JSON for backup or transfer |
| `import_memories` | Bulk import memories from a JSON array |
| `ingest_document` | Feed in a document (README, API docs) to auto-extract memories |
| `save_session_summary` | Save a summary of what was accomplished in this session |
| `list_tags` | View all tags in use across your memories |
| `link_memories` | Connect related memories with named relationships |
| `get_memory_links` | Explore the knowledge graph around a memory |
| `get_memory_versions` | View edit history of a memory |
| `get_analytics` | Memory health dashboard with self-tuning insights (filterable by project) |
| `promote_memory` | Promote a project memory to global scope |
| `consolidate_memories` | Merge related memories into comprehensive summaries using Ai |
| `save_task` | Create a persistent task with status and priority tracking |
| `get_tasks` | Retrieve tasks for the current project, pick up where you left off |
| `update_task` | Change task status, priority, or description as you work |
| `save_correction` | Store a "wrong approach → right approach" pattern to avoid repeated mistakes |
| `set_reminder` | Set a reminder that surfaces at the start of your next session |
| `get_stale_memories` | Find memories that may be outdated for review or cleanup |
| `get_file_changes` | See what files changed since your last session |
| `feedback_memory` | Signal whether a recalled memory was useful or irrelevant to improve future recall |
| `generate_skills` | Trigger skill generation from your corrections and preferences, or preview candidates with dry run |
| `save_rule` | Save a mandatory rule that surfaces in every session, bypasses all scoring and decay |
| `list_rules` | List all mandatory rules for the current project and/or globally |
| `delete_rule` | Delete a mandatory rule by ID |
| `get_intent` | Read the project's Intent document, the owner's plain-English source of truth |
| `set_intent` | Create or replace the project's Intent document (versioned; invariants are enforced by the guard) |
| `guard_check` | Ask before acting: allow, ask or deny for any proposed action, against remembered rules and the intent |
| `review_work` | Review finished work (description, output, message or transcript) against the intent |
| `voice_check` | Check a draft against the person's own writing voice: drift findings, review verdict, passed |
| `extract_principles` | Trigger Wisdom Engine to detect factual patterns across memory clusters |

## SDKs

Build your own integrations with the CogmemAi API:

- **JavaScript/TypeScript:** `npm install cogmemai-sdk`, [npm](https://www.npmjs.com/package/cogmemai-sdk) · [GitHub](https://github.com/hifriendbot/cogmemai-sdk)
- **Python:** `pip install cogmemai`, [PyPI](https://pypi.org/project/cogmemai/) · [GitHub](https://github.com/hifriendbot/cogmemai-python)

## Ai Wearables

Building glasses, a pin, a pendant or a watch? CogmemAi gives it a memory, free to start. Your device or its companion app sends what it hears as text. CogmemAi keeps the commitments, appointments, people and preferences, drops the small talk, and answers when the wearer asks.

```bash
# 1. Send what the device heard
curl -X POST https://hifriendbot.com/wp-json/hifriendbot/v1/cogmemai/wearable/ingest \
  -H "Authorization: Bearer cm_your_api_key_here" -H "Content-Type: application/json" \
  -d '{"device_id": "glasses-0042", "wearer_only": true, "segments": [{"speaker": "wearer", "text": "Dentist with Dr. Okafor is Thursday at 2:30."}]}'

# 2. When the wearer asks, recall the answer
curl -X POST https://hifriendbot.com/wp-json/hifriendbot/v1/cogmemai/recall \
  -H "Authorization: Bearer cm_your_api_key_here" -H "Content-Type: application/json" \
  -d '{"query": "when is my dentist appointment", "project_id": "wearable-glasses-0042", "scope": "project", "limit": 3}'
```

- **Free plan:** 500 memories, 500 extractions a month and 5 projects, no card required. Each device uses one project, and each request uses 1 to 3 extractions depending on its length.
- **Where it runs:** in the cloud. The device or its app needs an internet connection; nothing is installed on the wearable.
- **Bystanders:** set `wearer_only` to `true` and speech from other people is dropped before processing.

Full guide: [Memory for Ai Wearables](https://hifriendbot.com/memory-for-wearables/) · [API reference](https://hifriendbot.com/developer/api/)

## Memory Types

Memories are categorized for better organization and retrieval:

- **identity**: Who you are, your role, team
- **preference**: Coding style, tool choices, conventions
- **architecture**: System design, tech stack, file structure
- **decision**: Why you chose X over Y
- **bug**: Known issues, fixes, workarounds
- **dependency**: Version constraints, package notes
- **pattern**: Reusable patterns, conventions
- **context**: General project context
- **task**: Persistent tasks with status and priority tracking
- **correction**: Wrong approach → right approach patterns
- **reminder**: Next-session nudges that auto-expire
- **rule**: Mandatory directives that surface in every session, bypassing all scoring and decay

## Scoping

- **Project memories**: Architecture, decisions, bugs specific to one repo. Auto-detected from your repository.
- **Global memories**: Your coding preferences, identity, tool choices. Available in every project.

## Pricing

| | Free | Personal | Pro | Team (per seat) | Enterprise |
|---|---|---|---|---|---|
| **Price** | $0 | $3.99/mo | $9.99/mo | $49.99/mo | $99.99/mo |
| **Memories** | 500 | 1,000 | 2,000 | 10,000 | 50,000 |
| **Extractions/mo** | 500 | 500 | 2,000 | 5,000 | 20,000 |
| **Saves/mo** | 1,000 | 2,000 | 5,000 | 20,000 | 100,000 |
| **Projects** | 5 | 10 | 20 | 50 | 200 |
| **Judged guard_check and review_work** | | yes | yes | yes | yes |

Current plans and limits: [hifriendbot.com/pricing](https://hifriendbot.com/pricing/). The shell guard, rule packs and the migrate inventory work on every tier, including free. Start free. Upgrade when you need more. Or pay per operation with USDC on-chain, no credit card required.

## Privacy & Security

- **🛡️ Quantum-safe encryption at rest.** Memory content is encrypted with quantum-resistant cryptography, in cloud mode and local mode. Protected against both current threats and future quantum computers. In local mode the subject, category and tags are not encrypted, and the search index shows which words occur in each memory. In local and hybrid mode the default encryption key is generated for you and kept in `~/.cogmemai` beside the database. It protects a copy of `local.db` on its own. It does not protect against someone who can read your whole home folder, or a backup or sync that carries the folder along. Set `COGMEMAI_ENCRYPTION_KEY` to use a passphrase that is never written to disk. On macOS and Linux the database files are readable by your user only (0600), and so is `~/.cogmemai` (0700).
- **What leaves your machine is limited and scrubbed.** In cloud and hybrid mode the Claude Code hooks send short excerpts of each session so memories build themselves: your prompts, the commands and edits your Ai makes (each field cut to 500 characters), a session summary, and, for a project with an intent document, the diff of the turn for the intent review. Whole files and whole repositories are never uploaded. Before anything is sent or written to the local events log, secrets are replaced with a marker such as `[redacted:password]`: API keys, tokens, passwords, private keys, and credentials inside URLs and commands. A secret with no recognisable shape can still get through, so keep real credentials out of prompts. To send none of it, set `COGMEMAI_CAPTURE=off` and `COGMEMAI_INTENT_REVIEW=off`, or use local mode.
- **What you save is stored as written.** Memories you save yourself (`save_memory`, `save_rule`, `update_memory`, `import_memories`, `ingest_document`, corrections and reminders) are stored exactly as written, so do not save a credential you would not want stored. Session text passed along by `save_session_summary` and `extract_memories` is scrubbed like the hook uploads.
- **Retries never repeat a write.** Reads and saves are retried automatically after a transient network or server error. Any other write (import, extract, ingest, consolidate, update, delete, feedback, intent, guard and review checks) is retried only when the server cannot have acted on it: the connection was never made or was reset at once, or the server answered 429 or 503. After a timeout or a 500, 502 or 504 you get the error straight away, so nothing runs twice.
- **API keys cryptographically hashed** (irreversible) server-side.
- **All traffic over HTTPS.**
- **No model training** on your data. Ever.
- **Delete everything** instantly via dashboard or MCP tool.
- **No cross-user data sharing.**

Read our full [privacy policy](https://hifriendbot.com/privacy-policy/).

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `COGMEMAI_API_KEY` | Yes | Your API key (starts with `cm_`). Required in every mode. In local mode it acts as a license key: memories stay on your machine and the hooks send nothing. |
| `COGMEMAI_MODE` | No | Storage mode: `cloud` (default), `local` (data stays on your machine), or `hybrid` |
| `COGMEMAI_LOCAL_DB` | No | Path to local database (default: `~/.cogmemai/local.db`). Used in local and hybrid modes. |
| `COGMEMAI_API_URL` | No | Custom API URL (default: hifriendbot.com) |
| `COGMEMAI_ENCRYPTION_KEY` | No | Custom encryption passphrase for local mode. If not set, a key is auto-generated. A per-install salt is kept beside the database in `encryption.salt`; back it up with the database, because the passphrase alone cannot decrypt without it. |
| `COGMEMAI_CAPTURE` | No | Set to `off` to stop the hooks recording and uploading session text: no events log, no events upload, no auto-extract, no session summary. Memories you save yourself still work. Accepts `off`, `0`, `false`, `no`. |
| `COGMEMAI_INTENT_REVIEW` | No | Set to `off` to stop the end-of-turn review sending the diff of the turn. The local checks still run. Accepts `off`, `0`, `false`, `no`. |
| `COGMEMAI_LOCAL_ENCRYPTION` | No | Set to `off` to disable local encryption (not recommended). |

**Where the hooks read them.** The hooks run outside the MCP server, so `COGMEMAI_CAPTURE`, `COGMEMAI_INTENT_REVIEW` and `COGMEMAI_MODE` are read from two places: the environment Claude Code runs in, and the `env` block of the cogmemai server in `~/.claude.json`. Either place is enough. A server configured only in a project `.mcp.json` is not seen by the hooks; set the variable in your shell in that case.

## Support

- Issues: [GitHub Issues](https://github.com/hifriendbot/cogmemai-mcp/issues)
- Docs: [hifriendbot.com/developer](https://hifriendbot.com/developer/)

## License

MIT, see [LICENSE](./LICENSE)

---

Built by [HiFriendbot](https://hifriendbot.com), Better Friends, Better Memories, Better Ai. 🛡️ Quantum Safe.
