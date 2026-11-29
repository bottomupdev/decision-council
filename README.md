# Decision Council

English · [한국어](README.ko.md)

Decision Council is a local web app in which two AI models review the same decision independently, test each other's claims against the evidence, and produce a shared report. The report records each reviewer's first position and how it changed, the claims and evidence behind it, a summary of each option, and an implementation plan. Both reviewers check that the report represents them accurately and that the summaries and plans are fair. Until they have, the result is marked `pending`.

**Status:** Experimental. Provided as is, with no promise of support. Forks and contributions are welcome. The app's interface is in Korean. Reports are in English or Korean. The decision question sets the language, and the title decides only when the question has no Korean or Latin letters. A brief in another language gets English labels if its question or title uses the Latin alphabet, and Korean labels otherwise.

[Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md)

**Live runs cost money.** Even a review that stops after one cross-review round makes seven billable calls: two drafts, two cross-reviews, one report and two final checks. Each extra round adds two reviewer calls. Drafting the brief from free text, repository evidence checks, web research, retries and condition rechecks can add more. The amounts shown in the app are estimates based on usage and the rates you configure, so set spending limits and alerts with your providers too. [OpenAI project budgets](https://help.openai.com/en/articles/9186755-managing-your-work-in-platform-with-projects) · [Anthropic spend limits](https://platform.claude.com/docs/en/api/rate-limits#spend-limits)

## Why I built this

When I face an important decision, I often want to hear what several frontier models think. Asking them one by one and pasting answers back and forth rarely gets the best out of any of them. Ask one model and you get a single confident answer, and it's hard to tell whether it reflects the problem or just the way you phrased the question. Paste that answer into a second model and the second one anchors on it. Let the two talk it out and they drift toward polite agreement. Afterwards, nobody can say what was agreed, on what evidence, or what was left open.

Decision Council is my attempt to make that process systematic, so each model does its best work. The models first form their views independently, without seeing each other. Then they test each other's claims against the evidence, one claim at a time. You end up with a report that says plainly what they agreed on and what they didn't. The decision stays with you, the person the app calls the owner.

## What you get

- **Two first opinions formed independently.** Both reviewers draft at the same time from the same shared material, plus whatever they find themselves if independent web research is on. Neither can see the other's output while writing its first draft.
- **Claim-by-claim cross-examination.** Each reviewer marks every claim from the other side as accepted, rebutted, conditional, unresolved or needs-owner, and cites evidence. A factual claim accepted without verified evidence, or a judgment that rests only on a partial excerpt, is downgraded to unresolved.
- **More rounds only when there's a reason.** Another round runs only if new evidence has come in or one side has changed its position, up to three rounds in total. If the same points keep coming back, the review stops and records a stalemate.
- **Results that aren't dressed up.** Agreement, conditional agreement, documented disagreement and incomplete runs are reported as what they are. Anything left open is listed with both sides' reasons and the next check that could settle it. The app never forces a single conclusion.
- **A report both reviewers sign off on.** The app copies each reviewer's positions and the claim table word for word. Both reviewers then confirm that the report represents them accurately and that the summaries and plans are fair. If a reviewer switches position at the final check on the strength of unverified claims, the app won't accept that agreement and waits for the owner.
- **A record you can come back to.** Each report version gets a SHA-256 digest, and the optional GitHub Ledger stores an HMAC commitment to it that you can verify later. Results are saved on your computer by default (you can turn this off) and can also be logged to a GitHub issue.
- **You make the call.** The app and the models advise; they never make the decision.

## How this differs from having two models chat or debate

Letting two models talk or debate can surface ideas you hadn't considered. But it doesn't give you a review you can base a decision on, for several reasons.

| | Two models chatting or debating | Decision Council |
|---|---|---|
| First opinions | Whoever answers second starts from the first answer | Both reviewers write at once, without seeing each other |
| Structure | Open-ended conversation that gets blurrier the longer it runs | A claim table: every claim gets a verdict and evidence |
| Evidence | The more persuasive speaker tends to win | Claims must cite evidence IDs; unverified facts and partial excerpts can't settle anything |
| Stopping | When one side gives in or the conversation drags on, usually in easy agreement | A new round only on new evidence or a changed position; a stalemate ends the review |
| Agreement | It counts as agreement when a model says "I agree" | The app works it out from the options and conditions each reviewer chose |
| Summary | Whoever writes it can tilt it their way | Positions and claims are copied verbatim, and both sides check accuracy and fairness |
| Unsettled points | Fade away or get papered over | Listed under "Unresolved issues" (**합의하지 못한 점**) with both sides' reasons and the next check to run |
| Final say | The model's conclusion | Advice only; the owner decides |
| What you keep | A long transcript | Reports with a SHA-256 digest for each version, and an optional GitHub record you can verify with an HMAC |

You can assign the same model to both reviewers, but independent review works best with two different models. If you use the same one, the app says so on screen and in the report.

## When to use it

- Decisions with two or more options where criteria and trade-offs matter: choosing a technology, a date or venue, an operating practice, a policy draft
- Decisions where you can back up the facts with documents, links or a repository
- Decisions you may need to explain or revisit later

It isn't meant for questions with a known factual answer, matters of pure taste, or decisions you need right now. A live run calls the models several times, so it takes money and time.

## Run locally

You need Node.js 24 or later (the budget store uses `node:sqlite`). From the folder that contains `package.json`, run the following in PowerShell, Bash or Zsh:

```sh
npm ci --omit=dev --ignore-scripts
npm start
```

1. Open the `http://127.0.0.1:…` address shown in the terminal and enter the one-time access code.
2. Try **모의 실행** (demo mode), which uses built-in responses. For a live review, open **설정** (Settings), save your OpenAI and Anthropic API keys, and switch to **실제 API 실행** (live API).
3. Describe the decision in the main text box, or use the structured form. Pick a model for each role and your research options, look over the brief and sources, then start the review.
4. Download the Markdown or JSON report before you close the app. While the app is running, reloading the same tab brings back the review you had open.

**도움말** (Help) opens a walkthrough and a sample report. If port 8787 is taken, run `$env:COUNCIL_PORT = '0'` before `npm start` in PowerShell, or `COUNCIL_PORT=0 npm start` in Bash or Zsh, and the operating system will pick a free port.

On Windows, keys and PATs saved in Settings, along with the selected mode, are stored in `%LOCALAPPDATA%\DecisionCouncil\connections.dpapi`, protected by your Windows account. On macOS and Linux they last only as long as the app is running.

### Passing API keys from a terminal

Instead of using Settings, you can pass keys as environment variables. Keys saved in Settings take precedence. In PowerShell, use secure prompts:

```powershell
$env:OPENAI_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'OpenAI API key' -AsSecureString)).Password
$env:ANTHROPIC_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Anthropic API key' -AsSecureString)).Password
try { npm start } finally {
  Remove-Item Env:OPENAI_API_KEY, Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
}
```

In Bash or Zsh, read the keys in a subshell so they exist only for this launch:

```sh
(
  printf 'OpenAI API key: ' >&2
  IFS= read -rs OPENAI_API_KEY
  printf '\nAnthropic API key: ' >&2
  IFS= read -rs ANTHROPIC_API_KEY
  printf '\n' >&2
  export OPENAI_API_KEY ANTHROPIC_API_KEY
  npm start
)
```

## Evidence and research

- Paste public HTTPS links into the brief, then choose which ones the app may read. For private GitHub evidence, connect a repository with a fine-grained PAT scoped to **Contents: Read-only** on that repository. You can connect up to 20 repositories in Settings and choose one for each review. The app pins the current commit of the repository's default branch, selects up to six files to start with, and up to twelve files or excerpts in total after evidence checks.
- If you turn on independent web research, approve for each run either a public question or the parts of the brief that may be shared. If the brief includes repository evidence, or an HTTPS source failed to load, you can approve only a separate public question. Searching continues while a reviewer has an open question that could change the decision and a new query to try. The report shows why each reviewer stopped searching. You can list up to 20 allowed and 20 blocked domains, one per line. If you use both lists, the provider searches the allowed domains and the app drops results from blocked domains and their subdomains; if every allowed domain is blocked, the review proceeds without searching.
- Agreement on an option is reported separately from agreement on its conditions. A new or changed condition stays `pending` until the other reviewer responds. You can ask for a targeted condition check or save the result as it stands.
- Choose one to three cross-review rounds (three by default). Reviewers draft independently; in each later round, both receive the same evidence, claims and review history. Another round opens only if an open claim has new evidence, a change of position or verdict waiting for a reply, or a specific argument still unanswered. The report records why the rounds ended: settled, stalemate, round limit, stopped by the owner, or out of budget.
- When a reviewer asks the owner a question, you can answer it, skip it, or go straight to the report. A request for a document section must name phrases that appear only in that section. An excerpt that is already contained in existing evidence, or overlaps it by 80% or more, points back to that evidence. If several sections share the same heading and all repeat the requested phrases, the passage is ambiguous and doesn't count as new evidence. Claims backed only by partial excerpts stay unresolved. The report keeps every unresolved claim with both reviewers' reasons and the next checks.
- Before starting, the app reserves funds for the first round, the report, both confirmations and one revision, and it reserves each additional round before calling either reviewer. Up to two report revisions can address accuracy or fairness concerns; each uses one report-writer call and two confirmation calls.

## Budgets and models

Budgets for OpenAI and Anthropic are separate and optional. Leave a field blank and the app won't limit that provider; enter `0` to block its spending entirely. The app estimates and reserves the core review cost first, checks each request against the remaining balance, and may skip optional research. Usage it can't confirm is tracked separately. For hosted search, the estimate covers the first model pass plus one more pass per search. OpenAI documents a 128k web search context. Claude search adds input tokens without a smaller per-search cap, so the estimate allows for the full model context on each extra pass. Check your provider's billing for final charges. [OpenAI web search limits](https://developers.openai.com/api/docs/guides/tools-web-search#limitations) · [Claude search usage](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool#usage-and-pricing)

The budget database persists across restarts. By default it lives at `%LOCALAPPDATA%\DecisionCouncil\budget.sqlite` on Windows and at `$XDG_STATE_HOME/DecisionCouncil/budget.sqlite` on macOS and Linux, falling back to `~/.local/state/DecisionCouncil/budget.sqlite`. Set `COUNCIL_BUDGET_PATH` to use a different file.

**사용액 초기화** (Reset usage) starts counting usage from zero again without changing your limits; the totals from before the reset stay in the local database. If funds are still reserved for a request or review, you can reset once that work finishes.

The built-in models are `gpt-6.2-sol`, `gpt-6.2-astra`, `claude-opus-5-5` and `claude-fable-5-2`. You choose a model for each reviewer, the brief drafter and the report writer. Set `COUNCIL_OPENAI_MODEL` or `COUNCIL_CLAUDE_MODEL` to change a provider's default model. The rate overrides (`INPUT_PER_MTOK`, `OUTPUT_PER_MTOK`, `PER_SEARCH` and `INPUT_WINDOW`, prefixed with `COUNCIL_OPENAI_` or `COUNCIL_CLAUDE_`) apply only to that provider's default model. If you set a default model that isn't built in, configure all three rates and the search input window.

By default, the web app gives the two reviewers different models and, where possible, uses yet another model for drafting and writing. You can assign the same model to both reviewers. They are still called separately, but the app flags the choice in the review and the report, since the two may share the same biases and mistakes. To keep earlier AI recommendations from steering the review, provide original material rather than another model's analysis.

## Privacy and storage

| Operation | Where the data goes |
| --- | --- |
| Brief drafting and repository selection | The selected drafting model receives the brief and the candidate file paths; file selection uses only paths, sizes and extensions. You preview excerpts locally. Excerpts and shared material go to the drafting model only when you choose the evidence check, and any further excerpts are shown to you first. Starting the review sends the chosen material to the reviewers. |
| Live review and report writing | The reviewers and the report writer receive the brief, shared material, approved public-link and GitHub excerpts, and whatever earlier outputs their role requires. OpenAI Responses requests use `store: false`. Each provider's retention policy applies. |
| Independent research | The reviewers receive the approved public question, or the shareable brief and material. Queries they generate go to each provider's search tool. |
| Reading links and repositories | Public HTTPS links are fetched from your computer. GitHub requests use the fine-grained PAT you connected for that repository (scope it to Contents: Read-only). |
| Optional GitHub Ledger | Records go to the one repository connected under **설정** (Settings) → **GitHub 기록(Ledger)**, using its PAT. `metadata_only` stores allowlisted call metadata, with attempt numbers per role, stage, round and report version, plus an HMAC commitment for each report version. The verification key stays in your local JSON export. `metadata_only` can be written to a public repository, where the records become public. `full` stores the question, evidence, preparation audit, structured model outputs and report, and requires a private Ledger repository. When the Ledger is on, the app creates and verifies the issue before the first billed call and verifies each stage checkpoint. The preparation audit can include paths you excluded, read failures, and files skipped by the secret filter. Keep in mind that the Ledger repository and the source repository may not have the same people with access. |
| Local storage | On Windows, saved keys, PATs and the mode are protected with your account in `%LOCALAPPDATA%\DecisionCouncil\connections.dpapi`. On macOS and Linux they live only in the running process. Reviews are held in memory, and finished results normally expire after two hours; restarting the app loses any review in progress. Reviews that are waiting or finished are also saved locally by default. These files can contain private excerpts and the report verification key. Settings shows the folder and lets you turn saving off. |

To use the Ledger, open **설정** (Settings) → **GitHub 기록(Ledger)** and connect one repository, as `owner/repo` or its URL, with a fine-grained PAT that selects only that repository and grants **Issues: Read and write** (the default **Metadata: Read** is included). A dedicated private repository and a token with an expiry date are recommended. On save, the app checks the token format, that the token can read the repository and its issues, and whether the repository is private, public or internal. Write access can't be proven without writing, so for each review with the Ledger on, the app creates the issue and reads it back before the first billed call. Settings shows only the repository, its visibility and that a token is saved, and lets you replace or delete the connection. The token is stored like the other credentials and never appears in API responses, exports, reports or Ledger records.

The Ledger option appears in the review options only after you connect a repository, and only in live API mode. You opt in for each review. The Ledger defaults to `metadata_only`, and the app verifies every record by reading it back from GitHub. `metadata_only` can be written to a public repository, but the records become public; `full` requires a private repository, which the app checks again before every write. If recording fails, you can retry just the Ledger write from the review screen.

Local JSON files go to `%LOCALAPPDATA%\DecisionCouncil\runs` on Windows and to `$XDG_STATE_HOME/DecisionCouncil/runs` (or `~/.local/state/DecisionCouncil/runs`) elsewhere. Set `COUNCIL_RUNS_DIR` to use a dedicated folder. On POSIX systems, the folder is created with mode 0700 and the files with 0600.

If a drafted scope, settled decision, constraint or evidence scope runs past 2,000 characters, the preview marks the shortened fields. Use **안건 수정** (Edit brief) to fix them before you start.

## Reading the outcome

The review is advice; the owner makes the decision. The app calls the provider APIs directly from your computer and compares the option each reviewer chose and how each responded to the other's conditions.

The report opens with the **Conclusion** (**결론**): the outcome, whether the reviewers chose the same option, the status of each condition, and each reviewer's confirmed recommendation in their own words. The app adds no summary of its own; every line comes from the reviewers' confirmations or the agreement it computes from them. The round history, unresolved issues, option summaries, plans and claim tables follow.

A condition is an open premise that, if it turns out to be false, would lead the reviewer to recommend another option or withhold a recommendation. For example, a confirmed headcount of 78 is evidence for choosing a room, not a condition. Booking that room and getting routine sign-off are implementation steps. If a premise or its fallback changes, the other reviewer has to confirm it again.

During cross-review and the final check, each reviewer lists open premises (each with a fallback), established facts (each with supporting evidence IDs), and actions to take once a choice is made. Only complete, reviewed evidence can support an established fact, and the app marks which evidence qualifies. A response that breaks these rules, for example by naming a fallback that isn't one of the options or by citing a partial excerpt for an established fact, is rejected. Only premises that could change the decision affect `conditional agreement` and `conditions pending`; implementation steps never count as conditions.

A missing-evidence claim is settled when both reviewers point to the same evidence ID as the answer, or both rebut the gap citing the same supporting evidence. If they cite different evidence, the next eligible round asks each reviewer to check what the other cited. A check whose evidence hasn't changed isn't repeated, and round and budget limits still apply. The claim table and round history show which shared evidence settled the gap and in which round.

If a reviewer doesn't answer a claim again in a later round, the report keeps its last response and marks it "carried forward from round N" (**N라운드 응답 유지**). Only claims that neither reviewer has ever answered are listed under "Neither reviewer has responded yet" (**양쪽 모두 아직 답하지 않음**).

| Outcome | Meaning |
| --- | --- |
| agreement | Same option, no conditions, both final checks complete |
| conditional agreement | Both accept the same option and its conditions |
| conditions pending | Same option, but a condition is still waiting for a response |
| disagreement documented | The reviewers chose differently or dispute a condition; both recommendations are kept |
| execution incomplete | A required stage or the final accuracy check didn't complete |
| owner no response | No response from the owner within 24 hours; findings up to that point are kept |

## Configuration

Keys, GitHub repositories, the Ledger, budgets, models for each role and local saving are all set in the app. The environment variables that remain cover what the app can't set from its own screens:

| Variable | Why it isn't in Settings |
| --- | --- |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` | An optional alternative to Settings for passing keys from a terminal. Keys saved in Settings take precedence. |
| `COUNCIL_PORT` | Needed before the server starts. |
| `COUNCIL_BUDGET_PATH`, `COUNCIL_RUNS_DIR` | Storage locations for the budget database and saved reviews. |
| `COUNCIL_OPENAI_MODEL`, `COUNCIL_CLAUDE_MODEL` and the `COUNCIL_OPENAI_*` / `COUNCIL_CLAUDE_*` rate overrides | Replace a provider's default model, including one that isn't built in, and its rates. |
| `COUNCIL_RUN_LIVE_PILOT`, `COUNCIL_PILOT_*` | Development only: the paid pilot described below. |

The default storage locations also follow the operating system's `LOCALAPPDATA` or `XDG_STATE_HOME`, and maintainers use `SCRUB_TERMS` for the release scrub described in [Contributing](CONTRIBUTING.md). The GitHub Ledger has no environment variables.

## Development

To work on the app, install all dependencies, including the test tools, with `npm ci --ignore-scripts`, then run `npm test`. This is the same suite CI runs on Windows and Ubuntu. With Chrome installed, `npm run test:ui` also runs a demo review in a real browser and checks both report downloads; Playwright Core is a development-only dependency. Tests use local fixtures and mock providers, so you don't need API keys. See [Contributing](CONTRIBUTING.md) and the [security policy](SECURITY.md).

For a paid smoke test against the live APIs, set `COUNCIL_RUN_LIVE_PILOT=1` and run `node scripts/pilot.mjs` with your API keys. The pilot records to the Ledger only through a connection saved in Settings, never from environment variables or arguments. On Windows it uses the connection saved in `connections.dpapi`. On macOS and Linux saved connections last only while the app runs, so the pilot runs without Ledger modes and says so. With a private Ledger repository it tries `metadata_only` and `full`; with a public one it uses `metadata_only` for both cases. Set `COUNCIL_PILOT_CASE` to `openai` or `claude` to run only the scenario in which that provider writes the report. `COUNCIL_PILOT_APPROVE_REVISION=1` allows a report revision if one is needed, and `COUNCIL_PILOT_APPROVE_CONDITIONS=1` allows extra condition checks. Both can add charges.

## License

Apache-2.0. See [LICENSE](LICENSE).
