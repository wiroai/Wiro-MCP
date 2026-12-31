# Changelog

Notable changes to `@wiro-ai/wiro-mcp`. Releases before 2.0.0 are described on the
[GitHub Releases](https://github.com/wiroai/Wiro-MCP/releases) page.

## 2.17.0 (2026-12-31)

### Added

- `WiroClient` takes `refusedAddresses`: IP addresses that no file is downloaded from, in addition to the non-public ones,
  which are always refused. `upload_file`, the attachments of `send_agent_message` and the file fields of
  `set_agent_credentials` follow it for the link, for every address its host name resolves to and for every redirect. An
  entry that is not an IP address throws when the client is created.

Nothing changes without the option, so nothing changes for a server you run with `npx` or Docker.

## 2.16.0 (2026-12-30)

### Added

- Data Storage rules. `manage_data_storage` shows the rules and the connected storages, sets where Wiro stores files, and
  which storage of the user's own gets a copy of them, for the whole wallet, one team member, one API key, one way in or
  one agent, and removes such a rule.
  - Files are stored on the Wiro CDN (Paris, France), as without a rule, or in Istanbul (Türkiye). A connected storage, an
    S3 bucket or an SFTP server, gets a copy of every file or only of the files that are made. A `set` keeps what it leaves
    out as the rule has it.
  - The change summary says where the files will be stored, which storage gets a copy and of what, that the rule counts for
    files stored from then on and, for Istanbul, that their links begin with `https://api.wiro.ai`. `confirm: true` saves
    exactly that.
  - The summary warns when a wider rule does the same already or stores the files in Istanbul anyway, and when the storage
    takes no files at the moment.
  - A person connects, changes, tries and disconnects a storage on wiro.ai, under Controls, Data Storage. No tool does, and
    none takes an access key, a password or a private key: the texts tell the assistant to refuse one that is offered in
    the chat, and to say why.
- `get_controls` lists the Data Storage rules in `dataStorageRules` and the connected storages in `storages`: the name, the
  kind, whether it takes files, since when and why it takes none, how many files wait for their copy, and how many were given
  up and why. When they cannot be read, one line says so and the rest of the answer stands.
- The `controls` playbook explains the rules and has recipes for them.

### Changed

- `manage_data_retention`, `get_controls` and the `controls` playbook say that Data Retention deletes files from Wiro's
  servers and CDN, and that a copy in a storage of the user's own stays there until they delete it.
- `get_account` names all five kinds of controls.
- The `models` playbook says that the link to a result can begin with `https://api.wiro.ai` as well as with
  `https://cdn1.wiro.ai`. The tools pass on both as they came.

## 2.15.0 (2026-12-29)

### Added

- `manage_pii_protection` takes a `level` for a rule: `ai` (the default), `client` or `live`, the same levels a run can ask
  for. At `client` and `live` the person's own browser keeps the values, so these two count on wiro.ai only: they are for the
  whole wallet, a team member or the `web` surface, and a run from anywhere else goes at `ai` under such a rule. A set without
  a level never lowers a rule that is there.
- `list_model_regions` (models group): where Wiro's models run, the list on wiro.ai/product/model-regions.
  - Without an argument it lists the regions with how many models each has. `region`, `category` and `search` list the
    models that match, each with its regions, 50 at a time (`start`, `limit`).
  - `region` takes a region's id or a word of its name or place: "eu-south1", "Istanbul", or "US" for every region in
    the US. A region Wiro does not have is refused with the list of those it has.
  - A region is a place where Wiro operates servers or, for a model provider's model, the region of the provider's API
    that Wiro calls; the provider may run a request elsewhere. The `models` playbook says so too.
- `WiroClient.modelRegions()` calls `/Tool/Regions`.

### Changed

- The warning that the whole wallet's rule already covers a narrower one's runs comes only when its level is as high.

## 2.14.0 (2026-12-29)

### Added

- Data Retention rules. `manage_data_retention` sets how long Wiro keeps what a run was given and what it made after the
  run ends, for the whole wallet, one team member, one API key, one way in or one agent, and removes such a rule.
  - The change summary gives the time in words, the rule it replaces, how many earlier runs the rule covers, what goes
    and what stays, and `confirm: true` saves exactly that.
  - `earlier` also deletes the content of runs that finished before the change. It is off unless the user asks for it, and
    the summary says that this content cannot be brought back.
  - The summary warns when results are there for only a short time, when a wider rule already deletes the same content
    sooner, when narrower rules keep it longer, and what the rule deletes by its own age, from before the change too:
    older messages in chats with agents, Studio and the Workflow Agent soon after it is saved, with how many there are now,
    and activity logs and a team's records every day.
- PII Protection rules. `manage_pii_protection` makes every text model run of the whole wallet, one team member, one API
  key or one way in hide personal data from the model, whatever the run itself asks for, and removes such a rule. Any other
  model, such as one that makes pictures, gets its prompt as it was written.
- `get_controls` lists the rules of both kinds, in `dataRetentionRules` and `piiProtectionRules`. When they cannot be
  read, one line says so and the rest of the answer stands.
- The `controls` playbook explains both kinds and has recipes for them.

### Changed

- A finished run whose content a Data Retention rule deleted says so, so that an assistant never reads "completed" with
  nothing in it as a failure and pays for the run again. `run_model`, `get_task`, `wait_for_task`, `list_tasks`,
  `wait_for_workflow_run`, `list_workflow_runs` and `list_studio_results` all say it, and none of them offers to open or
  resume such a run.
- A run that such a rule covers says how long its content stays, so that its files and its answer are saved in time. The
  task tools also give it as `dataRetention` in the structured result. A turn that ended with tool calls also says how
  long Wiro waits for the next one, and a workflow's step or a run of a comparison made on wiro.ai whose end the time
  counts from. A run that no rule covers reads as before.
- `upload_file` says that under such a rule an uploaded file is deleted with the last run that used it.
- A file that was sent with a chat message and deleted since, such as by a Data Retention rule, is still named with the
  message. `send_agent_message`, `get_agent_message`, `cancel_agent_message` and `get_agent_conversation` give it with an
  empty `url`, which a client that listed an earlier version takes too. Before, such a file was left out.
- `get_account` names all four kinds of controls: what each does to a run, and whether this connection can change them.
- The objects a workflow run and the rows of `list_workflow_runs` come in take keys a later version adds.

## 2.13.0 (2026-12-28)

### Added

- Departments. Some of a team's members, under a name, share one monthly spend limit, and `manage_spend_limit` makes,
  changes and deletes them with `scope` group.
  - `group` names the department. `set` with a name the team does not have makes a new one from `amount_usd` and
    `add_members`; with the name of one that exists it changes what is given and keeps the rest. `remove` deletes the
    department and its limit, and its people stay in the team.
  - `add_members` and `remove_members` take e-mails or user ids, and `new_name` renames it. There is no argument for the
    whole list of people, so nobody is dropped by being left out of one.
  - The change summary names who joins, who leaves and who is in it afterwards, with what they spent together this month.
    When someone else changed the department in between, their change stays.
- `get_controls` and `get_account` list a team's departments, `get_controls` with their people and what each of them
  spent. They come in `departments`, apart from `spendLimits`, so a client that listed an earlier version keeps working.
  Both left a department's limit out until now.
- The `controls` playbook explains departments and has a recipe for a department's shared budget.

### Changed

- Removing a member's own spend limit names the limits of their departments among those that still apply.

## 2.12.0 (2026-12-25)

### Added

- `deploy_agent` takes the user's time zone as `timezone`, such as "Europe/Istanbul". The agent's scheduled tasks run on
  it, and the agent reads and gives times in it.
  - The assistant sends the user's own when it knows it, and does not ask for it. Left out, the agent starts in UTC, as
    before.
  - The quote names the time zone before anything is paid, and the deploy result names the one the agent has.
    `update_agent` changes it later.
  - A name that is no time zone, or an offset such as "+03:00", is refused before anything is read or quoted.

## 2.11.1 (2026-12-25)

### Changed

- The playbooks and `run_workflow` say what a start needs: the wallet must hold the least the run can cost, and at least
  $0.50. A run or a workflow it does not cover is refused before anything runs, and the message names the amount.
- After such a refusal the assistant is told to give the two amounts the message names and to offer settings that cost
  less, such as a lower resolution.

## 2.11.0 (2026-12-25)

### Added

- Regions. Some services keep each account in one region, such as the US or the EU, and only that region's server knows
  it. `connect_agent_connector` takes the region the user's account is in as `region`, such as "eu".
  - A new connection to a connector with regions asks for it: without `region` nothing is sent, and the answer names the
    regions with their addresses for the assistant to ask the user.
  - A connection keeps its region when `region` is left out. Another region starts over: the values and accounts are
    given again, and a working connection is replaced only after the user's yes, as with any replace.
  - A region the connector does not have, or a region for a connector that has none, is refused before anything is sent.
- `list_agent_connectors` names a connector's regions, in the list and with `name`. The state of a connection says the
  one it is in: "connected in region `eu`".

### Changed

- The connector and connection objects in the structured results of the connector tools and `get_my_agent` take keys a
  later version adds. This version gives the regions in the text only, because a client that listed an earlier version
  refuses a result with a key it does not know.

A connector without regions reads and connects as before.

## 2.10.3 (2026-12-24)

### Fixed

- A Studio run's cost in `list_studio_results`, `send_agent_message` and `get_agent_message` is what the run charged,
  with the list price beside it when a discount made them differ: "$0.0015 charged, list price $0.003". In the moment
  before the charge is recorded the text gives the list price and says so. A run that failed is not charged and shows
  no amount; it showed its list price before.
- `costUsd` on a Studio run in the structured result follows: what the run charged, its list price where no charge is
  recorded, and 0 or null for a run with no charge. A run stopped while it was running can still be charged when its
  work ends. Its description now says so.
- `list_workflow_runs` says "list price" beside a run's cost while the run goes on and until every step's charge is
  recorded.

## 2.10.2 (2026-12-23)

### Changed

- The agents playbook lists the approval policy's modes and what each waits for, with the new `manual-confirm`: the
  agent shows what a request will change, and the person who asked confirms it with one keyword before anything runs.
  It also says to set a connector tool to allow in Chat with that mode, so the person is asked once, and that
  `manual-multi` takes a keyword from a second listed person in the same chat.

## 2.10.1 (2026-12-22)

### Changed

- A model priced per output file can also charge for its input images: each one adds a set amount to every output
  file. The price texts now say so. `search_models`, `recommend_model` and `get_model_schema` write it after the
  price: "$0.05 / per output file, plus $0.01 per input image, on every output file". `get_model_schema` also gives
  the total, output files x (price + input images x $0.01), so 3 files from 2 images cost $0.21, and the fields whose
  images count. A mask or a markup does not count.
- `list_model_changes` gives a change of that amount its own line: "$0.01 → $0.0125 for each input image, on every
  output file".
- The notes on a workflow's estimate in `get_workflow` say what each image in a Start field adds, and how many the
  figure counts: "Each image in the `photo` input adds $0.03. This figure counts 1."

A price without that amount reads as before. The price rows in `get_model_schema`'s `_meta` already carried the amount
as `priceInput`, and the README now says how to count it.

## 2.10.0 (2026-12-20)

### Added

- An LLM run's warnings: what the run changed or left out in its inputs so the model could read them, such as a
  picture larger than the model reads, read at a smaller size ("Warning: picture 1 is 1728x2304 and the model reads
  pictures up to about 0.8 megapixels, so it was read at 756x1008."). Wiro gives them beside the answer from its
  2026-12-20 release, one line each and only when something was changed. The text of `run_model`, `get_task` and
  `wait_for_task` shows them under Warnings above the answer, with a line asking the assistant to tell the user. A
  Studio run (`list_studio_results`, an agent turn's model runs) and a workflow output that holds an LLM step's answer
  show them beside that answer. They are never part of the answer, its segments or `text`, so a program that reads the
  answer reads the same as before. On a run sent with only `prompt`, some models give the same line as the first line
  of the answer instead, with no Warnings section.

### Changed

- `run_model`, `get_task` and `wait_for_task` list a loose top-level output object, as `get_model_schema` does since
  2.2.0, and so do a Studio run and a workflow output item: a client that listed this version takes a key a later
  version adds there. The structured result does not carry the warnings yet: a client keeps the output schema it
  listed, and one that listed an earlier version would refuse a result with a key it does not know. A later version
  adds them as `warnings` once clients have listed this one. Structured results are the same as in 2.9.0.

## 2.9.0 (2026-12-20)

### Added

- `list_model_changes` lists a change's prices that the run works out (a price set when the run ends, a live session's
  turns) by the percent they move: "resolution 1080p: the price set when the run ends goes up by 25%", with the new
  rates when the change rewrites them. The structured result has them as `rates` (`settings`, `unit`, `percent`,
  `note`). The Wiro API lists them in `Tool/Changes` from its 2026-12-20 release; an older one answers without them
  and the list is as before.

## 2.8.2 (2026-12-20)

### Changed

- `get_my_agent`, `deploy_agent`, `apply_agent_skills` and `list_agent_skills` read the connector catalog in short
  (`AgentConnector/List` with `summary: true`): each connector's slug and title, all they use. On today's catalog of 52
  connectors that is about 16 KB instead of about 930 KB. `list_agent_connectors` still reads it in full, with how each
  connector connects and its tools. A Wiro that does not know `summary` answers in full, and the same two fields are
  read from that.

## 2.8.1 (2026-12-20)

### Fixed

- A price under a cent shows its first 5 significant digits wherever a tool writes a price (`search_models`,
  `get_model_schema`, `list_model_changes`, run estimates), with no trailing zeros and no exponent: $0.0010925, not
  $0.001093. Wiro moves a price by exactly the percent of a price change and keeps 5 significant digits of it, such as
  $0.00095 +15% = $0.0010925. `list_model_changes` still adds decimals while a price before and after would read the
  same.

## 2.8.0 (2026-12-19)

### Added

- `list_model_changes` (models group): Wiro's public list of model changes, the one on
  wiro.ai/product/model-changes. It lists the price changes scheduled on models, with each price before and after
  and the time it takes effect, the price changes of the last 90 days, and the models being retired, with the time
  new runs stop and the model to use instead. Times are UTC. A run that starts before a change's time pays the old
  price. `model` (owner/model) narrows it to one model. Free; it runs nothing.
- `WiroClient.modelChanges()` calls `/Tool/Changes`.
- `deploy_agent` takes `connectors`: outside services to choose for the agent, by slug from `list_agent_connectors`,
  at most 50 different ones (a repeated slug counts once), as the Connectors step of the build page on wiro.ai picks
  them. Choosing connects nothing and asks for no key: the agent keeps them, its Connectors tab lists them first, and
  `connect_agent_connector` connects each one after the deploy. They are checked against the catalog before the quote,
  which names them; a slug the catalog does not offer, such as a chat channel, is refused with nothing quoted or
  charged. If Wiro refuses them at the confirmed deploy, for one the catalog stopped offering after the quote, the
  result says nothing was created or charged and asks for a new quote without it.
- `list_my_agents` and `get_my_agent` show the connectors chosen when an agent was built (`chosenConnectors`), and
  `get_my_agent` names the ones with no connection yet, and any the catalog no longer offers, which cannot be
  connected.

## 2.7.1 (2026-12-19)

### Fixed

- `set_agent_credentials` takes `ordinal` only from 0 to 999: a list holds at most 1000 entries, and Wiro refuses a
  position past 999, naming the field. A larger one used to reach Wiro.
- `set_agent_credentials` takes `parent_field` only for a list whose entries have fields, such as Telegram's
  `groups`, as Wiro does. A list whose entries have no fields is written whole, like a list of text values.

## 2.7.0 (2026-12-18)

### Added

- Controls know ten surfaces: `apps` joins the nine, after `extension`. It covers Wiro's own apps, such as Wiro
  Translate: their runs counted as `mcp` before, and a limit or a rule on `mcp` no longer covers them. `get_controls` shows its spending, and spend limits, Model Access rules and
  `check_model_access` can name it. `check_model_access` checks a run through it with this connection's key unless a
  project or a member is named.

## 2.6.0 (2026-12-18)

### Added

- PII Protection. `run_model` and `send_agent_message` take `pii_protection`, one of four levels. `"off"` sends
  the text as typed. `"ai"` hides personal data in the text (names, email addresses, phone numbers, ID and card
  numbers, addresses) from the AI model, which reads a placeholder such as `[PERSON_1]` for each value; Wiro keeps
  the values, and the answer read back carries them. `"client"` and `"live"` hide them from the model too, and Wiro
  keeps none of them: the answer holds the placeholders, and the result's note lists each placeholder with its value
  once (later reads show the placeholders only). `run_model` takes it for text models: the text parameters, the chat
  messages and the tool outputs are covered, files are not. A run with it and the same run without it are two runs
  to the duplicate-run guard. Left out, a run is a plain run and a message follows the agent's own starting level.
  A result says which level applied and how many placeholders the model read, with Wiro's note when only part of a
  long text was checked. A protected turn that ended with tool calls is continued at the same level (its
  `nextAction` carries `pii_protection`, and so does a `wait_for_task` `nextAction`), so the tool outputs are hidden
  from the model too.

## 2.5.1 (2026-12-12)

### Fixed

- A model with a 100% discount for the user says that a run is free. Wiro takes nothing from deposits, coupon credit
  or store revenue for such a run, and the run starts with any balance, an empty one included. `search_models`,
  `recommend_model` and `get_model_schema` said that every discount comes off only the part of a charge paid from
  deposits, after coupon credit and store revenue pay at the list price, which holds only below 100%. The
  `discountPercent` field's description and the `models` and `billing` playbooks say the same, and the playbooks no
  longer say that such a run is refused with "Insufficient balance" under $0.50. The workflow minimum of $0.50 per
  model step is unchanged.

## 2.5.0 (2026-12-12)

### Added

- `get_model_schema` says when a parameter applies. A parameter that the model's form shows only while other
  parameters hold given values, such as SenseNova Realita's `lines`, which applies only while `voice` is `Text`, gets
  a `showWhen` field, `{"voice": ["Text"]}`. Its text marks it "required when `voice` is `Text`" instead of
  "required", and says to leave it out otherwise. A run does not ask for a parameter that does not apply, so
  `required` holds only while it applies.

### Fixed

- A model whose price rows use more than one price method gets one range per method, in the order of its rows, where
  the whole range took the unit of the cheapest row. In `search_models`, `recommend_model` and `get_model_schema`'s
  `pricing`, SenseNova Realita read "$0.04 to $1.5 / per second of input audio", up to $90 for a 60-second
  recording, and now reads "$0.04 to $0.07 / per second of input audio; $0.2 to $1.5 / per run".
- `get_model_schema`'s price table for such a model names the unit of each price under a header that names none,
  where every row took the unit of the first row in the header. Rows priced per output megapixel among other methods
  bring the rules for counting pixels.

## 2.4.0 (2026-12-09)

`WIRO_TOOLSETS` fails closed: a name that is not a tool group stops the server instead of being skipped, so a typo
never loads more tools than the list asked for.

A config whose `WIRO_TOOLSETS` holds such a name started in 2.3.1 and stops in this release, so check the value before
you update. Every install that runs `npx @wiro-ai/wiro-mcp@latest` takes the release at its next start.

### Breaking changes

- A `WIRO_TOOLSETS` name that is not one of `models`, `workflows`, `agents` and `controls`, even next to valid ones,
  stops the server before it loads any tool, and so does a value that names no group, such as `,`. The process exits
  with code 1, and the error on stderr lists the unknown names and the valid ones. It shows at most 10 names, each cut
  to 40 characters, and spells invisible characters such as a zero-width space as `\u200b`. Until now unknown names
  were skipped, and a value with no valid name loaded every group: `WIRO_TOOLSETS=model`, `readonly` or `all` loaded
  the controls tools (`manage_spend_limit`, `manage_model_access`) along with the rest, and `models,readonly` loaded
  the models group. Names stay case-insensitive and trimmed. Left out, empty or blank, `WIRO_TOOLSETS` still loads
  every group, since some clients pass an optional setting they were not given as an empty value.
- `parseToolsets` throws on those values instead of skipping the names. `createMcpServer` and `registerTools` throw
  when `options.toolsets` holds a name that is not in `TOOLSETS`, or is not a list; before, such a name was skipped.
  Both read `options.toolsets` once, so the list they check is the list that loads. A program that passes known names,
  in an array or a Set, or no `toolsets`, sees no change, except that `toolsets: null` now loads every prompt as well
  as every tool (it loaded no prompt).

### Added

- Key Access, the setting on a project's page that gives the project's API key Full, Run or Read Access. Where Wiro
  names the level, `get_account` and `get_controls` show it in a `**Key Access:**` line that says what the key can do,
  and, for a Run or Read Access key, in a new optional `keyAccess` field (`run` or `read`). A Full Access key, and a
  Wiro API that does not name the level, get the same structured answers as before.
- A Read Access key lists and reads saved workflows: `list_workflows` and `get_workflow` answer it as they answer a Run
  Access key, and its `**Key Access:**` line says so. Running, resuming, following and editing workflows stay refused.

### Changed

- The Docker client configs in the README pass `-e WIRO_TOOLSETS`, and the text says to add it. Without it, a
  `WIRO_TOOLSETS` set in a client's `env` never reached the container, and every group loaded.
- The README says that the conversation tools, which come with `workflows` as well as `agents`, also reach your
  deployed agents.
- An error answer from the Wiro API shows the messages of its `errors`, joined with a space, where it showed the
  whole JSON body: `Wiro API error 403: This project's API key has Read access: ...` instead of
  `Wiro API error 403: {"result":false,"errors":[...]}`. `WiroApiError.responseBody` keeps the whole body, and other
  JSON and plain text show as before.
- `get_account` and `get_controls` list a loose top-level output object, as `get_model_schema` does since 2.2.0, so a
  client that listed this version takes a key a later version adds. A client that listed the tools under an earlier
  version refuses the new `keyAccess` until it lists them again (in Claude Code, `/mcp` and reconnect); it comes only
  for a Run or Read Access key.

### Fixed

- A Run or Read Access key no longer gets "Workspace: unknown" from `get_account`: when the wallet's answer names the
  workspace, the team, the organization and the role come from it, and no team list is read. `deploy_agent` and
  `bind_agent_project` find the paying wallet's workspace the same way.
- A Read Access key, which can't read spend limits or Model Access rules, gets plain answers instead of errors.
  `get_account` says in one line that the key can't see spend limits, and `get_controls` gives the workspace, the
  Key Access and the dashboard links where it failed. A Run or Read Access key, which can't read the wallet's
  transactions, gets one line saying so from `get_account`. `check_model_access` refuses a Read Access key in one
  sentence.
- `get_account`, `get_controls`, `manage_spend_limit`, `manage_model_access` and `check_model_access` no longer tell a
  Run or Read Access key that only a team admin or the account owner can change spend limits and Model Access rules.
  They say that the key's Key Access keeps it from changing them, and that only someone signed in to wiro.ai can
  change the project's Key Access. In a team, `get_controls` names the team for a Run Access key, which can't read the
  teams, and says in one line that it can't list the members.
- A call that the project's Key Access refuses (HTTP 403) reads as Wiro's sentence, once, with no advice to try again.
  `wait_for_task` stops on it. `run_model`, `run_workflow` and `resume_workflow_run` give back the task or the run
  without asking to wait for it, as the wait would be refused too, and an agent message that Wiro queued says so,
  with no `nextAction` to keep waiting. `delete_agent_session` gives the sentence on its first call instead of asking
  to confirm a deletion the key can't make.

## 2.3.1 (2026-12-02)

A dependency update; the tools, their descriptions and their results are the same as in 2.3.0.

### Security

- cross-spawn 7.1.2, where the lock file had 7.0.6: the fix for
  [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m), command injection when a batch file is
  spawned on Windows. It comes with `@modelcontextprotocol/sdk`; this package's own code starts no process. The Docker
  image `wiroai/wiro-mcp:2.3.1` is built with it, and an npm or npx install of 2.3.1 resolves cross-spawn 7.1.2 or a
  later 7.x.

## 2.3.0 (2026-11-28)

The exact price of each setting, for programs that ask for it. `get_model_schema` gives a model's price rows in the
result's `_meta`, under `ai.wiro/priceList`, when the call asks for them with `_meta: { "ai.wiro/priceList": true }`
in its params. Each row has `inputs`, `price` and `priceMethod`, plus `note`, `priceExtra`, `priceInput` and
`maxSeconds` where the row has them. The rows come in Wiro's order and at list price; your discount stays in
`discountPercent`.

A program that prices the chosen settings itself, such as the Wiro browser extension, can then price them the way
Wiro bills them. Veo 3.1 at 4K and 8 seconds is $4.80, where the `pricing` sentence says "$1.6 to $4.8 / per run".

The rows come only on that ask. Some clients show a result's `_meta` to the model, and a price list can run to 300
rows. No assistant's client sends the ask, so no model reads the rows. With the ask and without it, the text and the
structured output are the same as in 2.2.0. A model without a price list gets no `_meta`.

Clients that connected under 2.2.0 need no reconnect: `_meta` is not part of the tool's output schema.

### Added

- `get_model_schema`: the model's `dynamicprice` rows in the result's `_meta`, under `ai.wiro/priceList`, when the
  call's `_meta` asks for them. The key is exported as `PRICE_LIST_META_KEY`, and the row type as `PriceListRow`.

## 2.2.0 (2026-11-28)

How many files a file field takes. `get_model_schema` now gives each file field's limit: `maxFiles` in its
structured output and "At most 3 files. More is refused." in its text. When a choice in another field lets a run take
more, such as an effect that takes a second image, `maxFilesByOption` lists that choice as
`{ parameter, value, maxFiles }`, and the text says "a run takes 2 files when `effectType` is `product-360`". The raise
is for a run only: a workflow step takes `maxFiles` whatever the choice. A field with no limit gets neither.

The limit is the field's `maxinputlength`. The Wiro API serves the field under that name from the release that
renames it; the name was misspelled before. Until that release this version shows no limit, as 2.1.0 does.

MCP clients that connected before the upgrade should reconnect (in Claude Code, `/mcp` and reconnect). A client that
listed the tools under 2.1.0 refuses the new `maxFiles` until it lists them again.

### Added

- `get_model_schema`: `maxFiles` and `maxFilesByOption` on `fileinput`, `multifileinput`, `multifileinputdrop` and
  `combinefileinput` fields, and an "At most N files" line under each such field in the text.

### Changed

- `get_model_schema`'s output schema takes keys a later version adds: its objects (the result, the model, a parameter
  group, item and option) no longer set `additionalProperties: false`. A client that listed 2.2.0 or later keeps
  working when a later version adds a field.

## 2.1.0 (2026-11-28)

Prices read in plain words. Wiro renamed the price methods of a model's `dynamicprice` options in one change, and
this release reads the new ids: `search_models` and `get_model_schema` print "$0.14 to $0.24 / per output file",
"$0.025 / per second of output video" or "Set when the run ends" after a price, never a method's code. Models can now
be priced per second of input video, and `get_model_schema` says how many seconds of each input count.

This release goes out with the Wiro API release that renames the methods. Before that release the API serves the
old ids and this version shows those models as "No fixed price"; after it, 2.0.0 does. Every install that runs
`npx @wiro-ai/wiro-mcp@latest` takes it at its next start.

### Changed

| Old id | New id | Words after the price |
|--------|--------|-----------------------|
| `cpr` | `per-run` | per run |
| `cps` | `per-run-second` | per second of run time |
| `cpo` | `per-output-file` | per output file |
| `cpt` | `per-total-token` | per input and output token |
| `cp-pixel` | `per-output-megapixel` | per output megapixel |
| `cp-promptlength` | `per-input-character` | per prompt character |
| `cp-audiosecondslength` | `per-input-audio-second` | per second of input audio |
| (new) | `per-input-video-second` | per second of input video |
| `cp-outputVideoLength` | `per-output-video-second` | per second of output video |
| `cp-realtimeturn` | `per-realtime-turn` | per conversation turn |
| `cp-readoutput` | `reported-price` | set when the run ends |

- A price per second of input audio or video names the inputs it measures. When an option sets `maxSeconds`,
  `get_model_schema` says so: "Each input counts at most 60 seconds." once when the options share it, or beside each
  price when they differ.
- `get_workflow` explains Wiro's estimate lines for a step priced per second of input video, and for a Start video
  input that feeds one.
- A row with a method this version does not know, an old id included, reads "No fixed price" and never shows the id.

## 2.0.0 (2026-11-25)

An agent's outside services are now **Connectors**: one catalog of services an agent can
connect, such as ad accounts, stores, social accounts, mailboxes and data sources. A
connected connector gives the agent its tools, named `<connector>__<tool>`, and a custom
skill tells the agent when and how to use them. Connectors replace the integrations that
were skills, together with the credential and sign-in tools that set them up. Skills are
now only how an agent works (reporting, copywriting, video, voice calls), and credentials
only what it runs on: its chat channels, Twilio Voice, settings and the Wiro project.

This release needs the Wiro API release that serves agent connectors. Every install that
runs `npx @wiro-ai/wiro-mcp@latest` takes it at its next start.

### New tools

| Tool | What it does |
|------|-------------|
| `list_agent_connectors` | Lists the connector catalog with how each one connects: a key (values typed on its Connect card), a sign-in, or a Wiro project. With `name` it shows one connector in full: each value to ask for and where it comes from, its account choices, the tools the agent gets, and its setup and revoke steps. With `agent_guid` it adds each connector's state on that agent and lists the agent's connections. |
| `connect_agent_connector` | Connects a connector to an agent. A key connector takes its values and connects at once; values are never shown back. A sign-in returns a link the user opens in their own browser; a sign-in with the service's own OAuth takes the keys of the user's own app in the same call. A connector that offers both takes `mode`. The Wiro AI Models connector (`wiro`) runs with the agent's own Wiro project: connecting it binds the project it names (or this connection's) to the agent as `bind_agent_project` does, with the same checks, and first shows the project, the one it replaces (`replacesProject`), the wallet that pays and the scheduled tasks and custom skills the project turns on. `accounts` saves account ids the user already knows with the connect, such as TikTok Ads advertisers. A sign-in with account choices says to choose them once it finishes; a new sign-in keeps the ones the connection already holds and says so. `status` waits for a sign-in to finish. A call with values missing sends nothing and lists what to ask for. Replacing a working connection, or connecting a Wiro project, takes `confirm: true`. |
| `set_agent_connector_accounts` | Lists the account choices of a connected connector (ad accounts, pages, properties, channels, apps) with the accounts its connection reaches, and saves the ones the user picks. The agent then acts only on those. It works the same for a connector served by the service itself, such as the advertisers of a TikTok Ads sign-in, and a sign-in the service revoked is answered with the `connect_agent_connector` call that connects it again, with no confirm step first. |
| `disconnect_agent_connector` | Shows what a disconnect removes and which scheduled tasks stop (a task keeps running while another connector it can use is connected), then removes the connection with `confirm: true` and asks the service to revoke a sign-in where it supports that. |
| `answer_agent_approval` | Answers an approval card: a Connector action whose permission is Ask, which the agent did not run. `allow` runs this call once, `always` also lets the action run without asking from now on in the columns that ask for it (agent admins only; a Block stays blocked, and an action the connector has not listed yet is allowed only this once), and `decline` turns this call down. Without `confirm` it shows the card, its exact request and what the answer does; with `confirm: true` it answers, and an approval returns the new turn the agent goes on in, which `get_agent_message` reads. Wiro's refusals (`approval_expired`, `approval_done`, `approval_blocked`, `approval_in_channel`, 96, 97) come back with what to do. |
| `get_agent_connector_permissions` | Shows what an agent may do with a connector without asking: the three groups (Read-only, Create and send, Change and delete) and every action, each Allow, Ask or Block in Chat and in Autopilot, with its defaults and whether it has a setting of its own, what an action the connector has not listed yet does, and the approval cards a scheduled task, a channel chat or the agent's own work asked for that still wait. Agent admins only. |
| `set_agent_connector_permissions` | Sets a group or one action in Chat and Autopilot, or resets them. Without `confirm` it shows what changes for the agent and which actions it stops seeing; a confirm with the summary's `summary_id` saves exactly that change. When an action the connector has not listed yet loses its own setting and Wiro may have a default of its own for it, the summary names both values it can read (`to`, `or`). |

### Breaking changes

- `connect_agent_oauth` and `disconnect_agent_oauth` are removed, with their exports
  `registerConnectAgentOauth` and `registerDisconnectAgentOauth`. The connector tools take
  their place: `registerListAgentConnectors`, `registerConnectAgentConnector`,
  `registerSetAgentConnectorAccounts` and `registerDisconnectAgentConnector`.
- `set_agent_credentials` saves only chat channels, Twilio Voice, settings and the Wiro
  project key. A connector's key is refused with the tool that connects it. Its describe
  result has no `connectionModes` or `ownAppRedirectUri`, a credential's `kind` is
  `fields` or `channel`, fields carry no `modes`, and there is no `authmethod` field or
  key-file field any more.
- `list_agent_skills` lists Skills: its `category` input is gone, and a credential's setup
  carries no `oauth`, `connectionModes`, `wiroConnectAvailable` or `onlyInModes`. A
  connector's name points to `list_agent_connectors`.
- `get_agent_template`: a credential requirement carries no `oauth`, `connectionModes` or
  `onlyInModes`. The template's suggested connectors come as `suggestedConnectors`.
- `get_my_agent` and `deploy_agent`: credential states and `missingCredentials` items carry
  no `oauth`, and the next step for a missing credential is never a sign-in.
- `apply_agent_skills` takes Skills only; an outside service's name is refused with the
  connector tools to use.
- Setup proposals in an agent's chat: an add or remove names a Skill (`util-*`), and its
  `with` list holds Skills only. Connectors are proposed with connect and disconnect
  changes that name the connector's slug. A connector connects with `key`, `signin` or
  `project` (the Wiro project of the Wiro AI Models connector, `wiro`; `appkeys`, `token`
  and `page` are gone), as an add's `needs` and a connect change's own `mode` say. Chat
  channels are never proposed, and a key a proposal asks for is saved with
  `connect_agent_connector`.
- Agents are billed in dollars. An agent's `credits` (in `list_my_agents`, `get_my_agent`,
  `control_agent`, `manage_agent_billing` and `deploy_agent`) is replaced by `usage`, its AI
  usage in USD: what the plan includes this period, used and left, what each renewal
  includes, the Wiro balance that pays after it, and whether the agent is paused and why.
  `spend` adds what the agent cost this calendar month. A plan's price carries
  `includedUsageUsd` instead of `monthlyCredits`, in `pricing` and in the `deploy_agent` and
  `manage_agent_billing` quotes, whose results carry `includedUsageUsd` and
  `includedUsageNowUsd` instead of `monthlyCredits` and `creditsNow`. Model rates are
  `inputUsdPer1M`, `outputUsdPer1M` and `cachedInputUsdPer1M`, and a message's cost is
  `aiUsageUsd` instead of `creditsUsed`.
- Extra credit packs are retired. `get_my_agent` lists no `extraCreditPacks`, and
  `manage_agent_billing` with `buy_credits` quotes and charges nothing: it says the agent
  uses the Wiro balance after its plan's included usage, and that funds are added on
  wiro.ai. Its `pack` and `request_id` are ignored, and no answer carries a `requestId`.
- `get_agent_activity` (usage) reads the dollar ledger: `summary` holds this calendar
  month's AI usage the plan covered and from the balance, model runs and funds added, and
  the AI usage the plan includes each period, renewal to renewal (`includedUsd`, never shown
  beside the month's figures: a month that holds a renewal covers more than one period
  includes), and each of `transactions` its kind, title, model, tokens and costs by kind,
  `amountUsd` (absent on a plan payment from before Wiro kept what was paid), `direction`
  and `paidFrom`. `balance`, `extraPacks` and `byModel` are gone, `entries` reads one kind
  of row, and a log event's cost is `costUsd`.

### Changes

- Most changes reach a running agent live, from its next message, with no restart: a
  connector connected, disconnected or given new values, its accounts and permissions, a
  Skill turned on or off (except `util-voice-receptionist`, `util-twilio-channel`,
  `util-web-channel` and `util-newsletter-compose`), every custom skill and scheduled task
  change, `cs-approval-policy` included, and a new title. A setting that changes (time
  zone, session sharing, models, commands, setup from chat turned on or off), credentials
  and a new Wiro project still restart it. The `restart` answer of
  `connect_agent_connector`, `disconnect_agent_connector`, `set_agent_connector_accounts`
  and `set_agent_connector_permissions` can read `live`; `manage_agent_custom_skill`,
  `apply_agent_skills` and `update_agent` carry `live: true` for such a change, and the
  `setupResult` of a reply Wiro applied carries `live`. Before a change, the tools and the
  agents playbook say that a running agent gets most changes without a restart, and the
  answer says which happened.
- Connector actions can wait for approval. By default Create and send and Change and delete
  ask in chat and run in scheduled tasks. `send_agent_message`,
  `get_agent_message` and `get_agent_conversation` list a message's approval cards under
  `approvals`: `cardid`, `messageguid`, the connector, the action, where it came from, the
  request (`arguments`, or `preview` when it is too long, or `hidden` for a connector whose
  data terms keep requests out of storage), `status`, `alwaysChanges` and `expiresAt`, and
  `actionListed: false` when the connector has not listed the action yet, so Always allow
  can only allow that call once. A pending card carries the `answer_agent_approval` step that
  shows it, and it comes first in the next step. The turn Wiro starts after an approval
  reads as its line, such as "Allowed: Create a post in WordPress", with kind
  `approval_resume` and `approvalResume`, never as the prompt Wiro wrote for the agent.
- A reply that is only yes, always or no, sent while an approval card waits, is answered by
  Wiro, not the agent, and starts no turn: the first yes sent from here gets Wiro's listing of
  the exact request, only a later yes (or "yes N") allows it once, and always from here allows
  it once. `send_agent_message` returns `approvalReply`: the cards Wiro answered with the turn
  an approval started (read with `get_agent_message`; its live token is never passed on), or
  the cards it listed with their numbers. A reply read later carries `approvalAnswers` and
  `listedApprovals`.
- A card asked in a Telegram, Slack or Discord chat is answered there, by a reply in that
  chat; `answer_agent_approval` cannot answer it. Such a card carries `answeredIn` and no
  answer step, the listings say where it is answered, and `answer_agent_approval` passes on
  Wiro's `approval_in_channel` refusal.
- A scheduled task that comes with the agent's template keeps the template's text, which is
  the text the agent runs. `manage_agent_custom_skill` refuses a different text with Wiro's
  sentence and what can still change; the template's own text sent back changes nothing, and
  its schedule and switch change as before. `get_my_agent` and `manage_agent_custom_skill`
  mark such a task `editable: false`. `deploy_agent` refuses a text only for a task the
  template wrote a text for.
- Every agent plan payment counts the same money, the automatic renewal included: the
  balance's deposits, store revenue and coupon credit that is not limited to certain models.
  The `deploy_agent` quote shows the paying balance in its parts
  (`quote.wallet.couponCreditUsd` joins `storeRevenueUsd`), and a refusal for a short
  balance says what counts. `get_my_agent` shows what the agent's wallet can pay a plan with
  (`usage.planBalanceUsd`).
- An agent's AI usage after what its plan includes, and the $0.50 a new turn needs then,
  count the same money as a plan payment: coupon credit limited to certain models never pays
  an agent's AI usage. `usage.balanceUsd` in `get_my_agent` and `list_my_agents` is what that
  AI usage can draw on, so it can read less than `get_account` shows. The agents and billing
  playbooks and the README say so.
- `get_my_agent` lists the agent's connectors with their state and the accounts chosen.
- `get_agent_activity` (logs) names who connected or disconnected a connector, or set its
  accounts (`CONNECTOR_CONNECTED`, `CONNECTOR_DISCONNECTED`, `CONNECTOR_ACCOUNTS_SET`), as
  it names who changed the agent. `CONNECTOR_REAUTH`, a connector that has to be connected
  again, is Wiro's own row and names no one.
- A tool call that neither ran nor failed reads so: a Connector action that waits for a
  person's approval is `held`, a call refused while a person has Take Control of the
  agent's screen is `paused`, and a Connector action refused because its permission is
  Block is `blocked`. `get_agent_activity` (logs) keeps such a row's `status`, which stands
  in place of `ok` and `error`, and its line says "held for approval", "paused during Take
  Control" or "blocked by a Connector permission", where it read as a call that ran or
  failed. A message's `toolsUsed` carries the same three statuses.
- `get_agent_activity` (logs) keeps Wiro's mark on a turn's cost that is an estimate. When
  Wiro measures an agent's model calls itself, a `token_usage` row's cost is the turn's calls
  priced at the agent's rates, and what was billed is in the agent's `ai-usage` ledger rows,
  which add calls up across turns. Such an event carries `costEstimate: true` beside
  `costUsd`, its line reads "cost $0.07 (estimate)", and a note below the rows says where
  the billed amount is. The mark was dropped, so an assistant read the estimate as what was
  billed. An event's line now names its cost, which only the structured result held.
- `bind_agent_project` sets the Wiro project the agent's video and voice skills run models
  with. The agent's own model tools come from the Wiro AI Models connector (`wiro`), which
  always runs with that same project; connecting it binds its project the same way, and
  while it is connected a bind moves its tools to the new project and its wallet. It gives
  only Wiro's model, task and file upload tools, plus read-only docs search and playbooks,
  and its calls count as the agent's own: the agent's spend limits and Model Access rules
  apply, and account, agent and billing calls are refused.
- `send_agent_message` and `get_agent_message`: a proposed connect change carries how its
  connector connects (`mode`). A sign-in or a Wiro project is never connected by a reply, so
  its next step is `connect_agent_connector`, whatever the card's age; a key card's is what
  its connector needs. A connector that reads connected already gets no step. Both return the
  connectors Wiro's answer to a reply leaves to connect (`setupNext`), also on a later read,
  and the next step connects a sign-in or a Wiro project among them without waiting for a
  restart. A later read of Wiro's listing of a proposed change marks it as a listing
  (`listedSetupChanges`), as `send_agent_message` does, and `get_agent_conversation`
  carries both fields.
- A message refused because the agent's setup is not finished names its missing settings
  only: connectors do not hold an agent's start. `control_agent` reads Start's new wording of
  that refusal as before.
- The `deploy_agent` quote and result name the connectors a template suggests, or a custom
  build's skills work with. `list_agent_skills` names the Connectors each Skill works with
  (`suggestedConnectors`), by their catalog titles; none connects by itself.
  `apply_agent_skills` names the ones the skills it turned on work with that the agent has
  not connected (`connectorsToConnect`), as an add card's `needs` does.
- `manage_agent_custom_skill` says which connectors a scheduled task needs to run, and that
  a custom skill is how the agent learns to use a connector's tools.
- The agents playbook, the server instructions, the `deploy_agent` prompt and the README
  describe connectors, how each kind connects, account choices and disconnecting. They name
  the agent's model tools' connector by its catalog title, Wiro AI Models (`wiro`), and say
  that a sign-in with the user's own app needs the redirect URI from its setup steps added to
  that app before its keys go in `values`. `list_agent_skills` gives `video_generation` as its
  capability example: `image_generation` is no longer a capability.
- `list_agent_connectors` shows `wiroApp` on a connector that also signs in with Wiro's own
  app, which only the agent's Connectors tab in the Wiro web app uses; a sign-in through this
  server always takes the user's own app's keys.
- Plans are read from Wiro's plan list (`includedUsageUsd`, else the plan's price) and said
  as "Pro $30 a month, includes $30 of AI usage" in the catalog, the deploy quote and
  `get_my_agent`.
- Agent plans are paid only from the Wiro balance: `subscribe`, `renew`, `change_plan` and
  `deploy_agent` quote "paid from your Wiro balance" (the team's for a team agent), and no
  card checkout, billing portal or dashboard card payment is offered. A card plan from
  before that is paid by card through its period, then moves to the balance and renews from
  it (one whose period ends within 7 days after Wiro's email announcing the move renews
  once more by card first): its plan changes are quoted from the balance. `cancel` ends a
  card plan with its period instead, with nothing charged or refunded, and `renew` undoes
  that before then or brings back a card plan that has ended, paid from the balance;
  `delete_agent` waits until a card plan has ended. A charge the balance cannot cover is
  refused with code 97 and `neededusd`, and the answer says how much to add on wiro.ai,
  with nothing charged. A `manage_agent_billing` quote whose charge the balance cannot pay
  yet (a renewal, a new plan, or a move to a larger wallet plan) says so before the confirm
  step: what that balance can pay a plan with, and the amount to add.
- A cancelled wallet plan ends at its period end, as a card plan does: the cancel quote of
  `manage_agent_billing` and a move to a larger plan on a cancelled plan name that end,
  where they said about a day after it. A wallet short at renewal keeps the plan active
  while Wiro tries again for up to a day after the period end, and the playbooks say so,
  where they said the plan ends instead of renewing.
- An active plan's renewal or end is named as Wiro shows it, never a moment gone by: the
  plan line of `get_my_agent` and `list_my_agents`, a move set for the renewal, the
  `manage_agent_billing` quotes (`startsAt` included), `control_agent`'s stop and
  `delete_agent`'s card plan. They named the period end, which is gone by while Wiro tries a
  wallet plan's renewal again. The subscription carries that moment as `renewsOrEndsAt`; an
  answer without it names the period end, as before.
- A move to a larger plan while the plan's renewal is due is refused at the
  `manage_agent_billing` quote with Wiro's own sentence, which its pricing answer carries
  as `planChange.refusal`: no price, no confirm step, and nothing is sent. The quote read
  "$0.00 now" with a confirm step that Wiro then refused, and that refusal read as an
  outcome that may have taken effect. A Wiro that still quotes the charge refuses it at
  the confirm in the same words, which now read as a refusal before any charge.
- While Wiro says a plan's renewal is due (`usage.renewalDue`), the plan line of
  `get_my_agent` and `list_my_agents` reads "renewal due now (once the balance can pay it,
  it renews within 15 minutes)", and a move set for the renewal starts "from the renewal
  due now". It read "renews after" the time of the answer. An answer without the flag reads
  as before.
- With nothing included (no live plan), the usage line reads AI usage instead of Included AI
  usage, as on the agent's page, and says "nothing included (no active plan)", where it read
  "$0.00 of $0.00 included" (`list_my_agents`: "no AI usage included"). `usage.period` is
  described as what it is: a month tag, the month the current plan period started in, not
  the period itself.
- A message or a start refused because the agent's included usage is used up and the
  balance is short (code 97 with `agentusage`) keeps Wiro's answer and says where funds are
  added; `neededusd` marks a plan payment refusal instead, and no pack is offered.
- An answer from a Wiro API before agents were billed in dollars has no `usage`: the agent's
  usage is then worked out from its credit fields, which count hundredths of a dollar.
- The agents, billing and controls playbooks, the server instructions, the prompts and the
  README say AI usage in dollars, the balance after the plan, and how spend limits and
  Model Access rules count an agent's usage. Every agent plan charge, the automatic renewal
  included, counts toward the limits of the whole wallet, the member who paid for it and the
  `agent` surface, and a plan payment made with an API key, as every payment through this
  server is, also toward that key's limits, which can refuse it with code 93.
- The model runs Studio starts are your own tasks: `list_tasks` lists them, and `get_task`,
  `wait_for_task`, `cancel_task` and `kill_task` work on them by their id.
  `list_studio_results` still lists them with their prompts, and only it reads Studio's older
  runs, which Studio ran on its own account. `list_tasks` also says that a deployed agent
  calling it through its Wiro AI Models connector sees only its own tasks.
- A task's status reads in words, such as `Completed`, `Failed` or `Running: producing
  output`, in place of its status code (`task_postprocess_end`, `task_output`), in
  `get_task`, `wait_for_task`, `run_model`, `list_tasks`, `get_task_price`, their progress
  messages and a workflow step's details in `wait_for_workflow_run`. An assistant passed the
  code on to the person, who could not read it. The structured result keeps the code as
  `task.status` and has the words beside it as `task.statusText` (a workflow step's details
  as `taskStatusText`), since some clients show the model the structured result before the
  text. The task tools' descriptions say to tell a person the words, never the code.
- Controls know nine surfaces: `studio`, `workflow-agent` and `workflow` join the six.
  Messages to Studio and the Workflow Agent, the models Studio runs for a person and workflow
  runs with their steps count on them, whichever way they come in, so a limit or a rule on
  `web`, `api` or `mcp` does not cover that work. `get_controls` shows their spending, and
  spend limits, Model Access rules and `check_model_access` can name them.
  `check_model_access` checks a Studio or Workflow Agent message, and a workflow run, with
  this connection's key unless a project or a member is named. Studio's and the Workflow
  Agent's work is checked on the turn's project: the key the message came with, or the
  workspace's Studio project for a message sent on wiro.ai.
- The `wiro-mcp-server` command names itself to Wiro with `x-wiro-client: wiro-mcp/<version>`,
  so the runs of a local install, the Docker image included, count on the `mcp` surface (Spend
  Limits, Model Access, Task/List) instead of `api`. A `WiroClient` that other code builds
  sends no such header. The header is the caller's own word: a limit or a rule that must hold
  for whoever holds the key belongs on the key (scope `project`).
- An agent runs only with an active plan. One without reads as paused with `pausedReason`
  `plan` in `get_my_agent` and `list_my_agents`, whatever the balance holds, and a message or
  a start Wiro refuses for it (code 97 with `agentusage`) points to `manage_agent_billing`
  with `renew` or `subscribe` instead of adding funds.
- `get_account` lists an agent's AI usage its plan covered (`USAGE (AGENT PLAN)`) with
  `inPlan: true`, no `direction` and no sign, as the Transactions page shows it "(in plan)":
  it moved no money, so it is no charge. A row names its agent from `useragentguid` and the
  way in that made it (`surface`).
