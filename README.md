# n8n-nodes-gaius-lex

An n8n community node for connecting workflows with the Gaius-Lex API.

Use it to search legal sources, ask legal questions, run OCR and anonymization, process async legal analysis jobs, and plug Gaius-Lex capabilities into your automation flows.

## Features

- Search legal sources directly from n8n
- Run question answering and agent-based workflows
- Upload files and continue only when they are fully processed
- Manage, download, and attach files the agent works on
- Transcribe recordings and run OCR
- Run Gaius tools and the tools published by your organization
- Process async jobs by waiting for the result, polling, or webhook callbacks
- Use legal analysis endpoints like abusivity, theses analysis, alignment, rule analysis, and KRS tools

## Installation

Install the package in your n8n environment:

```bash
npm install n8n-nodes-gaius-lex
```

For a local custom setup, place this project in your n8n custom nodes directory and build it:

```bash
npm install
npm run build
```

## Credentials

Create a `Gaius-Lex API` credential in n8n and provide:

- `API Key` - sent as `Authorization: Api-Key <KEY>`
- `Base URL` - defaults to `https://api.gaius-lex.pl`, but may point to any absolute HTTP(S) endpoint you control

## Security Notes

- `Temp Token` fields are masked in the n8n UI
- The node validates `Base URL` and `Callback Endpoint` as absolute HTTP(S) URLs
- Redirects are disabled for outbound API calls to reduce accidental credential leakage across hosts
- Async `requestId` values are validated as UUIDs before being inserted into request paths
- Large uploads and very large text / JSON inputs are rejected early to reduce accidental overload
- Files, text, and callback URLs are still sent to the configured Gaius-Lex-compatible API, so only use trusted hosts

## Available Operations

The `Gaius-Lex` node currently supports the following operations.

### Search and Sources

- `Available Sources`
- `Search`
- `Search - Literal`
- `Get Legal Document`
- `Agent Profiles`

### Files

Files on the drive of the API key's account (`/data/user_data`), which the agent and the tools can use.

- `File - Upload`
- `File - Wait for Upload`
- `File - Get Upload Status`
- `File - List`
- `File - Get`
- `File - Get by Path`
- `File - Download`
- `File - Rename or Move`
- `File - Delete`
- `Folder - Create`
- `Folder - Delete`

### Chat with the Agent

- `Chat - Start`
- `Chat - Send Message`
- `Chat - Wait for Answer`
- `Chat - Answer Question`
- `Chat - Reject Question`
- `Chat - Cancel Answer`
- `Chat - Get`
- `Chat - List`
- `Chat - Rename`
- `Chat - Delete`
- `Chat - List Files`
- `Skills - List`

### Tools

- `Tool - Run`
- `Tool - Get Run`
- `Tool - Cancel Run`
- `Tool - List`
- `Tool - Get Info`

### External Documents

The `external/` folder of the API key.

- `External - Upload File`
- `External - Get Document`
- `External - List Documents`

### Answering

- `Answer - Create (Poll)`
- `Answer - Get Status`
- `Answer - Create (Webhook)`

### OCR and Text Processing

- `OCR - Create`
- `OCR - Get Status`
- `Transcription - Create`
- `Transcription - Get Status`
- `Anonymization`
- `Doc Verification - Create`
- `Doc Verification - Get Status`

### Beta Operations

- `[BETA] Abusivity - Create (Poll)`
- `[BETA] Abusivity - Get Status`
- `[BETA] Abusivity - Create (Webhook)`
- `[BETA] Theses Analysis - Create (Poll)`
- `[BETA] Theses Analysis - Get Status`
- `[BETA] Theses Analysis - Create (Webhook)`
- `[BETA] Alignment - Create (Poll)`
- `[BETA] Alignment - Get Status`
- `[BETA] Alignment - Create (Webhook)`
- `[BETA] Alignment - Rule Extraction`
- `[BETA] Rule Analysis - Create`
- `[BETA] Rule Analysis - Get Status`
- `[BETA] KRS Lookup`
- `[BETA] KRS Lookup by NIP`
- `[BETA] KRS Text Analysis`
- `[BETA] KRS Agreement`

### Legacy Operations

The API documentation no longer covers these endpoints. Use the `File` and `Chat` operations in new workflows.

- `External - Vectorize File (Legacy)`
- `Agent - Create (Poll) (Legacy)`
- `Agent - Get Status (Legacy)`
- `Agent - Create (Webhook) (Legacy)`

## Waiting for Results

Uploads, OCR, transcriptions, agent answers, and analyses run in the background. With `Wait for Completion` on, the node checks the job for you and passes the result on only when it is ready, so you do not need a `Wait` node and a loop.

- `Poll Interval (Seconds)` - how often to check the job, 5 by default
- `Maximum Wait (Minutes)` - the node fails after this time, 30 by default. The job keeps running, and the error message contains its ID, so you can still read the result later

The switch is on by default for operations that start a job. Turn it off to get the job ID right away and pick the result up elsewhere with `File - Wait for Upload`, `Chat - Wait for Answer`, or a `Get Status` operation, which has the same switch.

The node fails when the job fails, for example when one of the uploaded files cannot be processed or needs a password. Two cases need a decision and are returned as a result with the status `waiting_for_user`:

- the agent asked a question: read `pending_question` and use `Chat - Answer Question` or `Chat - Reject Question`
- a tool run waits for a decision in the Gaius-Lex app

Nodes added before this feature keep returning the `request_id` right away. Turn `Wait for Completion` on in the node to change that.

## Usage Notes

- Input items are processed one after another. To upload several files at once, put them in one item and list their binary fields in `Binary File`, e.g. `data,attachment`
- Files can have up to 25 MB, recordings for transcription up to 200 MB
- Use webhook operations when Gaius-Lex should call back to your workflow endpoint
- File-based operations such as uploads, OCR, and transcription expect binary input data
- JSON fields in the node, such as messages, rules, or source filters, must contain valid JSON
- Callback endpoints must be absolute HTTP(S) URLs

## Example Flows

### Search legal sources

1. Add the `Gaius-Lex` node
2. Select `Search`
3. Fill in `Query` and optional filters like `Language`, `Date From`, or `Categories`
4. Run the node to receive search results as JSON

### Ask a legal question

1. Select `Answer - Create (Poll)`
2. Enter the question text
3. Run the node. It waits for the answer and returns it in `answer`

### Upload a file and ask the agent about it

1. Pass a binary file into the node and select `File - Upload`. The next node starts when the file is ready
2. Add a second `Gaius-Lex` node and select `Chat - Start`
3. Enter the `Message` and set `Attachment File IDs` to `{{ $json.files[0].file_id }}`
4. Continue the conversation with `Chat - Send Message` and the returned `session_id`

### OCR a file

1. Pass a binary file into the node
2. Select `OCR - Create`
3. Set the binary property name, default `data`
4. Run the node. It waits for the result and returns it in `text`

### Run webhook-based async analysis

1. Select a webhook-enabled operation such as `Answer - Create (Webhook)`
2. Provide your callback URL in `Callback Endpoint`
3. Optionally include a `Temp Token` for verification
4. Receive the result asynchronously in your n8n webhook flow

## Development

Install dependencies and build the node:

```bash
npm install
npm run build
```

Run the tests against a local stand-in for the API:

```bash
npm test
```

This package is configured as an n8n community node and builds to `dist/`.

## License

MIT
