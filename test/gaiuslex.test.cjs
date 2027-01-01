const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const { GaiusLex } = require('../dist');
const { operations } = require('../dist/nodes/GaiusLex/operations');
const { API_KEY, binaryItem, runNode, startApi } = require('./helpers.cjs');

const ID = '6a0f0000-0000-4000-8000-000000000001';
const TURN = '6a0f0000-0000-4000-8000-000000000002';
const FILE = '6a0f0000-0000-4000-8000-000000000003';
const QUESTION = '6a0f0000-0000-4000-8000-000000000004';

const UPLOAD = 'POST /api/v2/files';
const UPLOAD_STATUS = `GET /api/v2/files/uploads/${ID}`;
const SESSION = `GET /api/v2/chat-sessions/${ID}`;

const uploadState = (status, file = {}) => ({
	body: { request_id: ID, status, files: [{ name: 'a.txt', status, file_id: status === 'done' ? FILE : null, ...file }] },
});
const session = (status, messages = [], active = TURN) => ({
	headers: { ETag: '"rev-1"' },
	body: { id: ID, active_turn_id: active, turns: [{ id: TURN, status, messages }] },
});
const markdown = (content) => ({ message_id: FILE, format: 'markdown', content });
const question = (resolution) => ({ message_id: QUESTION, format: 'question', content: { prompts: [{ text: 'Which?' }], resolution } });

async function withApi(routes, run) {
	const api = await startApi(routes);
	try {
		return await run(api);
	} finally {
		api.close();
	}
}

describe('GaiusLex node', { concurrency: true }, () => {
	it('implements every operation offered in the UI', () => {
		const { properties } = new GaiusLex().description;
		const offered = properties.find(({ name }) => name === 'operation').options.map(({ value }) => value);
		assert.deepEqual([...offered].sort(), Object.keys(operations).sort());
		for (const { name, displayOptions } of properties) {
			for (const operation of displayOptions?.show?.operation ?? []) {
				assert.ok(offered.includes(operation), `${name} is shown for unknown operation ${operation}`);
			}
		}
	});

	describe('file upload', { concurrency: true }, () => {
		it('waits until every file is processed', async () => {
			await withApi(
				{
					[UPLOAD]: [{ ...uploadState('pending'), status: 202 }],
					[UPLOAD_STATUS]: [uploadState('pending'), uploadState('processing'), uploadState('done')],
				},
				async (api) => {
					const [item] = await runNode(
						api,
						{ operation: 'fileUpload', binaryFile: 'data, second', pollInterval: 1 },
						{ items: [binaryItem({ data: ['a.txt', 'first file'], second: ['b.txt', 'second file'] })] },
					);
					assert.equal(item.json.status, 'done');
					assert.equal(item.json.files[0].file_id, FILE);
					assert.deepEqual(item.pairedItem, { item: 0 });
					assert.equal(api.count(UPLOAD_STATUS), 3);

					const { raw, headers } = api.requests[0];
					assert.equal(headers.authorization, `Api-Key ${API_KEY}`);
					assert.match(raw, /name="files"; filename="a\.txt"[\s\S]*first file/);
					assert.match(raw, /name="files"; filename="b\.txt"[\s\S]*second file/);
					assert.match(raw, /name="path"\r\n\r\n\/data\/user_data\r\n/);
					assert.match(raw, /name="on_conflict"\r\n\r\nrename\r\n/);
				},
			);
		});

		it('returns right away when waiting is off', async () => {
			await withApi({ [UPLOAD]: [{ ...uploadState('pending'), status: 202 }] }, async (api) => {
				const [item] = await runNode(
					api,
					{ operation: 'fileUpload', waitForCompletion: false },
					{ items: [binaryItem({ data: ['a.txt', 'x'] })] },
				);
				assert.equal(item.json.status, 'pending');
				assert.equal(api.requests.length, 1);
			});
		});

		it('can wait in a separate node', async () => {
			await withApi({ [UPLOAD_STATUS]: [uploadState('processing'), uploadState('done')] }, async (api) => {
				const [item] = await runNode(api, { operation: 'fileUploadWait', requestId: ID, pollInterval: 1 });
				assert.equal(item.json.status, 'done');
			});
		});

		it('fails when a file fails or needs a password', async () => {
			await withApi({ [UPLOAD_STATUS]: [uploadState('done', { status: 'failed', error: 'unreadable' })] }, async (api) => {
				await assert.rejects(runNode(api, { operation: 'fileUploadWait', requestId: ID }), /a\.txt \(unreadable\)/);
			});
			await withApi({ [UPLOAD_STATUS]: [uploadState('processing', { status: 'password_required' })] }, async (api) => {
				await assert.rejects(runNode(api, { operation: 'fileUploadWait', requestId: ID }), /password-protected file: a\.txt/);
			});
		});

		it('gives up after the maximum wait and names the request', async () => {
			await withApi({ [UPLOAD_STATUS]: [uploadState('processing')] }, async (api) => {
				await assert.rejects(
					runNode(api, { operation: 'fileUploadWait', requestId: ID, pollInterval: 300, maxWait: 1 }),
					new RegExp(`Upload ${ID} did not finish within 1 min`),
				);
			});
		});

		it('survives temporary errors while waiting', async () => {
			await withApi(
				{ [UPLOAD_STATUS]: [{ status: 503 }, { drop: true }, { status: 429, headers: { 'Retry-After': '1' } }, uploadState('done')] },
				async (api) => {
					const [item] = await runNode(api, { operation: 'fileUploadWait', requestId: ID, pollInterval: 1 });
					assert.equal(item.json.status, 'done');
				},
			);
		});

		it('stops waiting when the execution is cancelled', async () => {
			await withApi({ [UPLOAD_STATUS]: [uploadState('processing')] }, async (api) => {
				const abort = new AbortController();
				setTimeout(() => abort.abort(), 300);
				await assert.rejects(
					runNode(
						api,
						{ operation: 'fileUploadWait', requestId: ID, pollInterval: 20 },
						{ abortSignal: abort.signal, continueOnFail: true },
					),
				);
			});
		});
	});

	describe('request polling', { concurrency: true }, () => {
		const routes = () => ({
			'POST /api/v1/answer/poll': [{ status: 202, body: { request_id: ID } }],
			[`GET /api/v1/answer/poll/${ID}`]: [
				{ status: 202, body: { status: 'processing' } },
				{ body: { status: 'success', answer: 'Yes' } },
			],
		});

		it('waits for the answer in new nodes', async () => {
			await withApi(routes(), async (api) => {
				const [item] = await runNode(api, { operation: 'answerPollCreate', question: 'Q', pollInterval: 1 });
				assert.equal(item.json.answer, 'Yes');
			});
		});

		it('still returns the request_id in workflows saved with version 1', async () => {
			await withApi(routes(), async (api) => {
				const [item] = await runNode(api, { operation: 'answerPollCreate', question: 'Q' }, { typeVersion: 1 });
				assert.deepEqual(item.json, { request_id: ID });
			});
		});

		it('reports the reason of a failed job', async () => {
			await withApi(
				{ [`GET /api/v1/ocr/poll/${ID}`]: [{ status: 500, body: { status: 'error', reason: 'Broken scan' } }] },
				async (api) => {
					await assert.rejects(
						runNode(api, { operation: 'ocrPollGet', requestId: ID, waitForCompletion: true }),
						/answered 500 .*Broken scan/,
					);
				},
			);
		});
	});

	describe('chat', { concurrency: true }, () => {
		it('starts a conversation and returns the answer', async () => {
			await withApi(
				{
					'POST /api/v2/chat-sessions/': [{ ...session('streaming'), status: 202 }],
					[SESSION]: [session('streaming'), session('complete', [markdown('Part 1'), markdown('Part 2')], null)],
				},
				async (api) => {
					const [item] = await runNode(api, {
						operation: 'chatCreate',
						message: 'Review this contract',
						attachmentFileIds: FILE,
						pollInterval: 1,
					});
					assert.equal(item.json.answer, 'Part 1\n\nPart 2');
					assert.equal(item.json.session_id, ID);
					assert.equal(item.json.pending_question, null);
					const [created] = api.requests;
					assert.ok(created.headers['idempotency-key'].length >= 8);
					assert.deepEqual(created.body.first_turn.attachments, [{ fileId: FILE }]);
				},
			);
		});

		it('sends the current ETag with a follow-up message', async () => {
			const send = `POST /api/v2/chat-sessions/${ID}/turns`;
			await withApi({ [SESSION]: [session('complete')], [send]: [{ ...session('streaming'), status: 202 }] }, async (api) => {
				await runNode(api, { operation: 'chatSend', sessionId: ID, message: 'And now?', waitForCompletion: false });
				assert.equal(api.requests.find(({ key }) => key === send).headers['if-match'], '"rev-1"');
			});
		});

		it('hands a question of the agent over to the workflow, then answers it', async () => {
			await withApi({ [SESSION]: [session('waiting_for_user', [question('pending')])] }, async (api) => {
				const [item] = await runNode(api, { operation: 'chatWait', sessionId: ID });
				assert.equal(item.json.status, 'waiting_for_user');
				assert.equal(item.json.pending_question.message_id, QUESTION);
			});
			const answer = `POST /api/v2/chat-sessions/${ID}/turns/${TURN}/questions/${QUESTION}/answers`;
			await withApi(
				{
					[SESSION]: [
						session('waiting_for_user', [question('pending')]),
						session('waiting_for_user', [question('answered')]),
						session('complete', [question('answered'), markdown('Done')]),
					],
					[answer]: [{ ...session('streaming'), status: 202 }],
				},
				async (api) => {
					const [item] = await runNode(api, {
						operation: 'chatAnswerQuestion',
						sessionId: ID,
						answersJson: '[["Yes"]]',
						pollInterval: 1,
					});
					assert.equal(item.json.answer, 'Done');
					assert.deepEqual(api.requests.find(({ key }) => key === answer).body, { answers: [['Yes']] });
				},
			);
		});
	});

	describe('tools', { concurrency: true }, () => {
		const run = (status, rest = {}) => ({ status: 200, body: { run_id: ID, status, ...rest } });
		const routes = (last) => ({
			'POST /api/v1/tool-api/gaius.ocr': [{ status: 202, body: { run_id: ID, status: 'queued' } }],
			[`GET /api/v1/tool-api/gaius.ocr/runs/${ID}`]: [{ ...run('running'), status: 202 }, last],
		});
		const parameters = { operation: 'toolRun', toolId: 'gaius.ocr', toolInputsJson: '{"files":[]}', pollInterval: 1 };

		it('waits for the outputs', async () => {
			await withApi(routes(run('succeeded', { outputs: { text: 'ok' } })), async (api) => {
				const [item] = await runNode(api, parameters);
				assert.deepEqual(item.json.outputs, { text: 'ok' });
				assert.deepEqual(api.requests[0].body, { inputs: { files: [] } });
			});
		});

		it('fails with the error of the tool', async () => {
			await withApi(routes(run('failed', { error: { code: 'bad_file', message: 'Cannot read' } })), async (api) => {
				await assert.rejects(runNode(api, parameters), /failed: bad_file - Cannot read/);
			});
		});

		it('cancels a run', async () => {
			await withApi({ [`POST /api/v1/tool-api/gaius.ocr/runs/${ID}:cancel`]: [run('cancelled')] }, async (api) => {
				const [item] = await runNode(api, { operation: 'toolRunCancel', toolId: 'gaius.ocr', runId: ID });
				assert.equal(item.json.status, 'cancelled');
			});
		});
	});

	it('downloads a file as binary data', async () => {
		const content = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xff, 0x00]);
		await withApi(
			{
				[`GET /api/v2/files/${FILE}/content`]: [
					{
						body: content,
						headers: {
							'Content-Type': 'application/pdf',
							'Content-Disposition': `attachment; filename="umowa.pdf"; filename*=UTF-8''umowa%20sprzeda%C5%BCy.pdf`,
							'X-Gaius-Download-Kind': 'original',
						},
					},
				],
			},
			async (api) => {
				const [item] = await runNode(api, { operation: 'fileDownload', fileUuid: FILE });
				assert.equal(item.json.file_name, 'umowa sprzedaży.pdf');
				assert.equal(item.json.size_bytes, content.length);
				assert.equal(item.binary.data.mimeType, 'application/pdf');
				assert.deepEqual(Buffer.from(item.binary.data.data, 'base64'), content);
			},
		);
	});

	it('deletes a file answered with 204', async () => {
		await withApi({ [`DELETE /api/v2/files/${FILE}`]: [{ status: 204 }] }, async (api) => {
			const [item] = await runNode(api, { operation: 'fileDelete', fileUuid: FILE });
			assert.deepEqual(item.json, { deleted: true });
		});
	});

	it('reads external documents from the current path', async () => {
		await withApi({ 'GET /api/v1/external/documents/61144': [{ body: { fileId: 61144 } }] }, async (api) => {
			const [item] = await runNode(api, { operation: 'externalDocumentGet', fileId: '61144' });
			assert.equal(item.json.fileId, 61144);
		});
	});

	it('repeats the categories parameter', async () => {
		await withApi({ 'GET /api/v1/search': [{ body: { result: [] } }] }, async (api) => {
			await runNode(api, { operation: 'search', query: 'najem', categories: 'pl_judiciary, pl_acts' });
			assert.deepEqual(api.requests[0].query.getAll('categories'), ['pl_judiciary', 'pl_acts']);
		});
	});

	it('treats redirects as errors and never follows them', async () => {
		await withApi({ 'GET /api/v1/tool-api': [{ status: 302, headers: { Location: '/elsewhere' } }] }, async (api) => {
			await assert.rejects(runNode(api, { operation: 'toolList' }), /answered 302/);
			assert.equal(api.requests.length, 1);
		});
	});

	it('continues with the next item when configured to', async () => {
		await withApi({ 'GET /api/v1/krs': [{ status: 502, body: { detail: 'KRS is down' } }, { body: { name: 'ACME' } }] }, async (api) => {
			const output = await runNode(
				api,
				{ operation: 'krsLookupByNip', nip: '123-456-78-90' },
				{ items: [{ json: {} }, { json: {} }], continueOnFail: true },
			);
			assert.match(output[0].json.error, /answered 502 .*KRS is down/);
			assert.deepEqual(output[1].json, { name: 'ACME' });
			assert.equal(api.requests[0].query.get('nip'), '1234567890');
		});
	});
});
