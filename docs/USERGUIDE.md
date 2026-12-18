# LLM Composer — User Guide

A concise guide to the four features of the LLM Composer Thunderbird extension:
**Compose**, **Summarize**, **Organise Folder**, and **Create Report**.

For installation and first-time setup, see the [README](../README.md).

## Contents

- [Where the features live](#where-the-features-live)
- [Compose an email](#compose-an-email)
- [Summarize a conversation](#summarize-a-conversation)
- [Organise a folder](#organise-a-folder)
- [Create a report](#create-a-report)
- [Run a workflow](#run-a-workflow)
- [Settings reference](#settings-reference)

## Where the features live

| Feature | How to reach it |
| --- | --- |
| Compose | While writing an email: `Ctrl+Alt+L`, or the **LLM Composer** button / menu in the compose window |
| Summarize | While writing a reply: `Ctrl+Alt+K`, or the compose-window menu |
| Cancel | While a request runs: `Ctrl+Alt+C` |
| Organise Folder | Main window: `Ctrl+Alt+O`, or the **LLM Composer** toolbar button → **Organise folder** |
| Create Report | Main window: `Ctrl+Alt+R`, or the **LLM Composer** toolbar button → **Create Report…** |
| Workflows | Main window: the **LLM Composer** toolbar button → **Workflows** → a workflow, **Edit Workflows…** or **Last Workflow Results** |

Shortcuts can be changed under **Add-ons Manager → Settings ⚙ → Manage Extension Shortcuts**.

Before anything works, configure the LLM endpoint on the options page and grant host
access (see [README → Configure plugin](../README.md#configure-plugin)).

---

## Compose an email

Turn a short instruction into a full email draft.

1. Open a new email (or a reply) in the composer.
2. Type a brief prompt in the body, e.g. *"Ask Alice to reschedule Thursday's call to Friday."*
3. Press `Ctrl+Alt+L`.

The extension gathers context — your instruction, the reply quote (if any), and
optionally your recent sent mail to the same recipient — asks the LLM to write the
email, and replaces the body with the result. Your signature and any quoted reply are
re-appended. The signature always belongs to the identity currently selected in **From**,
even if you switched it after opening a reply. Recent sent mail is only taken from that
identity's own account. A subject is generated when the field is empty.

**Tips**

- Enable *Use last few mails to same recipient as context* in settings so the LLM
  matches your usual tone (formal vs. informal) with that person.
- The tone/format is guided by the **LLM Context** setting — edit it to change how
  drafts are structured.
- Press `Ctrl+Alt+C` to cancel a request that is taking too long.
- Only **plain-text** composing is fully supported.

---

## Summarize a conversation

Condense a long reply thread into a short summary and answer its open points.

1. Open a **reply** to a conversation (so the quoted thread is present).
2. Press `Ctrl+Alt+K`.
3. A popup shows the summary and the open points you need to address. Points with a fixed set of
   answers are shown as lists to pick from (one or several options), open questions get a text box.
   Every point and the optional "Anything else to include?" box can be left empty.
4. Click **Write answer** (or `Ctrl+Enter`). Your answers are written into the composer as instructions
   and the reply is generated exactly like with **Compose**.

Closing the popup leaves the email untouched.

---

## Organise a folder

Let the LLM sort the messages in the current folder into folders you define.

### One-time setup

On the options page, under **Organise Folder**, add one **rule** per destination folder:

- **Folder path** — e.g. `/INBOX/Work` (use **Show available folder paths** to list and
  copy the exact paths from your mailbox).
- **Description for the LLM** — free text telling the model what belongs there,
  e.g. *"Invoices, receipts and billing."*

Folder paths have no account. With several accounts, a path is looked up in the account of the
folder being organised first, so mail never moves into another account's folder of the same name.

Emails that don't clearly match any rule are left where they are.

### Running it

1. Select the folder you want to sort in the main window.
2. Press `Ctrl+Alt+O`, or click the **LLM Composer** toolbar button → **Organise folder**.

Messages are classified and moved in chunks, so progress is durable even if you stop
early. While it runs, the toolbar entry shows a **percentage**; click it (or the button)
to cancel — you'll still get a summary of what was moved so far.

### Confirm moves before applying

Controlled by the *Confirm moves before applying* setting:

- **On** (default) — a window lists each email with a dropdown to pick (or override) its
  destination. Nothing moves until you click **OK**.
- **Off** — emails are moved automatically as they are classified.

---

## Create a report

Ask a question about your mailbox and let the LLM search your messages agentically and
write a report.

1. Press `Ctrl+Alt+R`, or click the **LLM Composer** toolbar button → **Create Report…**, to open the report window.
2. Set the **scope**:
   - **Days in the past** — how far back to search.
   - **Accounts** — which accounts to search (defaults to the current folder's account). Tick
     several, or **All accounts**. The picker is disabled when there is only one account.
     *Local Folders* is hidden (and never searched) unless you tick **Include Local Folders in
     the report's account list** on the options page.
   - **All folders** ↔ **Single folder** toggle; when *Single folder* is on, use the
     picker to choose which one of that account's folders (defaults to the current folder).
     With several accounts ticked, the toggle is locked to *All folders*.
3. Type your request, e.g.
   *"A to-do list of open items addressed to me"* or
   *"How long Alice took to reply over the last 120 days."*
4. Press the **send** button (or `Enter`).

The LLM searches message metadata first and reads full message bodies only as needed,
keeping token use in check. A live counter shows LLM/tool calls while it works; press
**Stop** to abort.

**After a report is generated**

- **Linked emails** — the report cites the emails behind its statements as inline chips.
  Click a chip to open that email in a tab, or its **↩** button to start a reply to it.
  (The links work within the current Thunderbird session.)
- **Refine** — type a follow-up instruction and send again; the report continues the
  same conversation (e.g. *"group these by sender"*).
- **Refine current text without search** — tick this checkbox (available once a report
  exists) to have the model only rewrite/restructure the current report text via chat,
  without searching your mailbox again or spending the search budget.
- **Versions** — each generation and refinement is kept as a version. Use the
  **‹ N / M ›** controls next to the Report heading to step back and forth between them.
- **Edit** — edit the report in place as Markdown; click **Done** (or press `Ctrl+Enter`) to keep
  the edit, or `Esc` to discard it. Copy and save use your edited text, and the next refinement
  builds on your version instead of the model's.
- **Files** — when *Let reports create files* is on, files the model created (e.g. a CSV table or
  an `.ics` event) are listed under the report. Nothing is written until you click a file or
  **Save all**; files go to `llm-composer/<date>/` in your download folder. The first save asks
  for the *downloads* permission.
- **New report** — discards the conversation and all versions and starts fresh.
- **Copy**, or save as **.txt** / **.md** — exported/copied text is plain text with the
  email links flattened to their labels (the citations are only clickable inside the report window).

**Saved prompts** — enter a name and click the **save** icon to store a report request
for reuse; pick it later from the **Saved prompts…** dropdown, or delete it with the trash icon.

---

## Run a workflow

A workflow bundles your morning routine: organise one or more folders — e.g. the inbox of each
account — and then generate a series of reports, such as a todo summary and a digest of a project
folder.

**Set it up** — toolbar button → **Workflows** → **Edit Workflows…** (or **Edit workflows…** on the
options page). Click **+ New workflow**, name it, then:

- **Organise**: add one row per folder to organise (account + folder). Every folder is organised with
  the folder rules and pre-filters from the options.
- **Schedule** (optional): run the workflow by itself while Thunderbird is open — **When Thunderbird
  starts** (at most once a day), **Daily at a set time** (optionally only on some weekdays), or
  **Every few hours**. For daily and interval schedules, tick **If Thunderbird was closed at that
  time, run shortly after it starts** to catch up on a missed run. Runs triggered at startup wait a
  minute so the accounts can sync first. The editor shows the last and the next run.
- **Reports**: add one card per report — a name, the request (or **Load saved prompt…**), the time
  window, and where to search: some accounts (none ticked = all), or a single folder. The time window
  is either the last N days or **Since the last run**: everything since the previous completed run of
  this workflow started (the first run falls back to N days).

Changes are saved automatically.

**Run it** — toolbar button → **Workflows** → the workflow's name (or **Run now** in the editor), or
let its schedule start it:

1. Every folder is classified first; nothing moves yet. The toolbar button shows the progress and
   its menu offers **Cancel**.
2. One **Confirm moves** window lists the proposed moves of all folders, grouped by folder. The
   workflow waits for it: **OK** applies the moves; **Cancel** or closing the window skips all of
   them. Either way the workflow then continues with the reports.
3. The reports are generated one after another; a failing report does not stop the others.
4. The **Workflow results** window shows what was moved per folder and every report. Each report
   can be edited in place (**Edit**), copied, saved as `.md`, or opened with **Refine…** in the report
   window to follow up on it (with your edits); files a report created can be saved from its card.
   Reopen the last results any time via **Workflows → Last Workflow Results**.

---

## Settings reference

Open the options page: **Hamburger Menu → Add-ons and Themes → LLM Composer → Options**.

### LLM API Settings

| Setting | Meaning |
| --- | --- |
| **URL** | The OpenAI-compatible endpoint — either the full chat route (`https://host/v1/chat/completions`) or just the API base (`https://host/v1`), in which case `/chat/completions` is appended for you. **Grant access** authorises the extension to reach this host (required). |
| **Api token** | Bearer token; leave empty for public endpoints. |
| **Request timeout (seconds)** | Abort requests after this long. `0`/empty = no timeout. |

### Context

| Setting | Meaning |
| --- | --- |
| **LLM Context** | Instructions that shape how composed emails are written (tone, format). |
| **Use last few mails to same recipient as context** | Feeds recent sent mail so drafts match your style with that person. |

### Response

| Setting | Meaning |
| --- | --- |
| **Remove `<think>` tag** | Strips `<think>…</think>` reasoning blocks from the output (on by default). |

### Organise Folder

Define **folder rules** (path + description) and choose whether to
**Confirm moves before applying**. See [Organise a folder](#organise-a-folder).

### Reports

| Setting | Meaning |
| --- | --- |
| **Default days in the past** | Prefilled search window in the report window. |
| **Max search results per query** | Cap on messages returned by one search. Lower = fewer tokens. |
| **Max agentic steps** | Upper bound on tool-calling iterations per report. Raise for more complex reports. |
| **Max message bodies per report** | How many full email bodies one report may read. |
| **Max total body characters per report** | Combined character ceiling across all bodies read; the main knob for predictable token use. |
| **Disable model thinking for reports** | Sends `chat_template_kwargs.enable_thinking=false` on every report request, so reasoning models such as Qwen3 (on vLLM/SGLang) answer faster with fewer tokens. Leave off if your endpoint rejects unknown parameters. |
| **Let reports read attachments** | Lets the model list a message's attachments and read text files (txt, csv, json, ics, md, html, eml…); their text counts against the body character budget. Off by default. |
| **Send images** / **Send PDF files** | Also send image attachments (needs a vision model) or PDFs (needs an endpoint accepting OpenAI-style `file` parts — many self-hosted servers do not). |
| **Max attachments read per report** / **Max attachment size (KB)** | Limits on what one report may read. Listing attachments is free. |
| **Let reports create files** | Lets the model create text files (md, txt, csv, json, ics, html) next to the report, which you save with a click. Off by default. |

Reports never read mail in **Junk** or **Trash** (including their subfolders) or mail marked as junk,
and attachment content is passed to the model as untrusted data.

### Model settings

| Setting | Meaning |
| --- | --- |
| **Context window** | Token budget used when trimming context. |
| **Other options (json)** | Extra request parameters (e.g. `{"model": "…", "temperature": 0.7}`). Use **Query available models** to list the endpoint's models and insert one. |
