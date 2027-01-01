import type { Buffer } from 'buffer';
import type { IBinaryKeyData, IDataObject } from 'n8n-workflow';
import * as chat from './chat';
import { MAX_RECORDING_BYTES, type OperationContext } from './context';
import { requestPoll, toolRunPoll, uploadPoll, waitUntilDone, type Poll } from './polling';

export type OperationResult = { json: IDataObject | IDataObject[]; binary?: IBinaryKeyData };
type Operation = (op: OperationContext) => Promise<OperationResult>;

const json =
	(run: (op: OperationContext) => Promise<IDataObject>): Operation =>
	async (op) => ({ json: await run(op) });

const segment = encodeURIComponent;

/** Returns the submitted job right away, or its result when "Wait for Completion" is on. */
async function finish(
	op: OperationContext,
	created: IDataObject,
	idField: 'request_id' | 'run_id',
	createPoll: (id: string) => Poll,
): Promise<IDataObject> {
	if (!op.bool('waitForCompletion')) return created;
	const id = created[idField];
	if (typeof id !== 'string' || !id) throw op.error(`Gaius-Lex returned no ${idField}, so the result cannot be awaited`);
	return await waitUntilDone(op, createPoll(id));
}

/** POST {path}, then GET {path}/{request_id}. */
const submit = (path: string, body: (op: OperationContext) => IDataObject): Operation =>
	json(async (op) => await finish(op, await op.post(path, body(op)), 'request_id', (id) => requestPoll(path, id)));

const readRequest = (path: string): Operation =>
	json(async (op) => {
		const requestId = op.uuid('requestId', 'Request ID');
		if (op.bool('waitForCompletion')) return await waitUntilDone(op, requestPoll(path, requestId));
		return await op.get(`${path}/${segment(requestId)}`);
	});

const webhook = (path: string, body: (op: OperationContext) => IDataObject): Operation =>
	json(
		async (op) =>
			await op.post(path, {
				endpoint: op.httpUrl('callbackEndpoint', 'Callback Endpoint'),
				temp_token: op.text('tempToken', 'Temp Token', 1024),
				...body(op),
			}),
	);

const textBody = (op: OperationContext): IDataObject => ({ text: op.text('text', 'Text') });

const answerBody = (op: OperationContext): IDataObject => ({
	question: op.text('question', 'Question'),
	simplify: op.bool('simplify'),
});

const alignmentBody = (op: OperationContext): IDataObject => ({
	...textBody(op),
	rules: op.jsonArray('rulesJson', 'Rules'),
});

function legacyAgentBody(op: OperationContext): IDataObject {
	const profileId = op.text('profileId', 'Profile ID', 256);
	return {
		max_tool_calls: op.number('maxToolCalls', 'Max Tool Calls', 1, 100),
		max_lex_budget_agent: op.number('maxLexBudget', 'Max Lex Budget', 1, 10000),
		permission_mode: op.param<string>('permissionMode'),
		source_filters: op.jsonObject('sourceFiltersJson', 'Source Filters'),
		...(profileId ? { profile_id: profileId } : {}),
	};
}

function docVerificationBody(op: OperationContext): IDataObject {
	const hasFile = op.text('docFileId', 'Document File ID').trim() !== '';
	return {
		deep_check: op.bool('deepCheck'),
		check_judiciary: op.bool('checkJudiciary'),
		check_interpretations: op.bool('checkInterpretations'),
		check_acts: op.bool('checkActs'),
		check_kio: op.bool('checkKio'),
		...(hasFile
			? { fileId: op.integer('docFileId', 'Document File ID', 1) }
			: { content: op.text('text', 'Text') }),
	};
}

function ruleAnalysisBody(op: OperationContext): IDataObject {
	const rules = op.jsonArray('rulesJson', 'Rules');
	const specialRuleIds = op.list('specialRuleIds', 'Special Rule IDs').map(Number);
	if (specialRuleIds.some((id) => !Number.isInteger(id))) {
		throw op.error('Special Rule IDs must be a comma-separated list of integers');
	}
	if (!rules.length && !specialRuleIds.length) throw op.error('Provide Rules or Special Rule IDs');
	const contractPartyId = op.text('contractPartyId', 'Contract Party ID', 256).trim();
	return {
		text: op.required('text', 'Text'),
		...(rules.length ? { rules } : {}),
		...(specialRuleIds.length ? { special_rule_ids: specialRuleIds } : {}),
		...(contractPartyId ? { contract_party_id: contractPartyId } : {}),
	};
}

const search = (path: string): Operation =>
	json(async (op) => {
		const dateFrom = op.text('dateFrom', 'Date From', 64).trim();
		const dateTo = op.text('dateTo', 'Date To', 64).trim();
		const categories = op.list('categories', 'Categories');
		return await op.get(path, {
			q: op.text('query', 'Query'),
			page: op.integer('page', 'Page', 1),
			page_size: op.integer('pageSize', 'Page Size', 1, 100),
			sort_by: op.text('sortBy', 'Sort By', 64),
			language: op.text('language', 'Language', 16),
			...(dateFrom ? { date_from: dateFrom } : {}),
			...(dateTo ? { date_to: dateTo } : {}),
			...(categories.length ? { categories } : {}),
		});
	});

const upload = (path: string, fields: (op: OperationContext) => Record<string, string>): Operation =>
	json(async (op) => {
		const names = op.list('binaryFile', 'Binary File');
		if (!names.length) throw op.error('Binary File is required');
		const files = await Promise.all(names.map(async (name) => await op.file(name)));
		const created = await op.upload(path, { files, ocr_mode: op.param<string>('ocrMode'), ...fields(op) });
		return await finish(op, created, 'request_id', (id) => uploadPoll(op, id));
	});

/** `GET`s a list page with its `offset` and `count`. */
const listPage = (path: string, qs: (op: OperationContext) => IDataObject = () => ({})): Operation =>
	json(
		async (op) =>
			await op.get(path, {
				...qs(op),
				offset: op.integer('offset', 'Offset', 0),
				count: op.integer('count', 'Count', 1, 1000),
			}),
	);

function fileNameFrom(contentDisposition: string | undefined): string | undefined {
	const encoded = /filename\*=(?:UTF-8|utf-8)''([^;]+)/.exec(contentDisposition ?? '')?.[1];
	if (encoded) {
		try {
			return decodeURIComponent(encoded.trim());
		} catch {
			// Malformed encoding: use the plain file name below.
		}
	}
	return /filename="?([^";]+)"?/.exec(contentDisposition ?? '')?.[1];
}

async function downloadFile(op: OperationContext): Promise<OperationResult> {
	const fileId = op.uuid('fileUuid', 'File ID');
	const outputField = op.required('outputBinaryField', 'Put Output File in Field', 128);
	const { body, headers } = await op.call<Buffer>({
		method: 'GET',
		path: `/api/v2/files/${segment(fileId)}/content`,
		binary: true,
	});
	const fileName = fileNameFrom(headers['content-disposition']) ?? fileId;
	const mimeType = headers['content-type']?.split(';')[0].trim();
	return {
		json: {
			file_id: fileId,
			file_name: fileName,
			size_bytes: body.length,
			download_kind: headers['x-gaius-download-kind'] ?? null,
		},
		binary: { [outputField]: await op.ctx.helpers.prepareBinaryData(body, fileName, mimeType) },
	};
}

async function remove(op: OperationContext, path: string, qs?: IDataObject): Promise<IDataObject> {
	await op.call({ method: 'DELETE', path, qs });
	return { deleted: true };
}

const toolPath = (op: OperationContext): string => `/api/v1/tool-api/${segment(op.required('toolId', 'Tool ID', 512))}`;

const krsNumber = (op: OperationContext): string => {
	const krs = op.required('krsNumber', 'KRS Number');
	if (!/^\d{10}$/.test(krs)) throw op.error('KRS Number must contain exactly 10 digits');
	return krs;
};

export const operations: Record<string, Operation> = {
	// Search and sources
	availableSources: json(async (op) => {
		const country = op.text('country', 'Country', 16);
		return await op.get('/api/v1/available-sources', country ? { country } : undefined);
	}),
	search: search('/api/v1/search'),
	searchLiteral: search('/api/v1/search_literal'),
	legalDocumentGet: json(
		async (op) => await op.get('/api/v1/document-glexid', { gLexID: op.required('gLexId', 'gLexID', 1024) }),
	),
	agentProfiles: json(async (op) => await op.get('/api/v1/agent-profiles')),

	// Files (Agent API v2)
	fileUpload: upload('/api/v2/files', (op) => ({
		path: op.required('folderPath', 'Folder Path', 2048),
		on_conflict: op.param<string>('onConflict'),
	})),
	fileUploadGet: json(
		async (op) => await op.get(`/api/v2/files/uploads/${segment(op.uuid('requestId', 'Request ID'))}`),
	),
	fileUploadWait: json(async (op) => await waitUntilDone(op, uploadPoll(op, op.uuid('requestId', 'Request ID')))),
	fileList: listPage('/api/v2/files', (op) => ({
		path: op.required('folderPath', 'Folder Path', 2048),
		recursive: op.bool('recursive'),
	})),
	fileGet: json(async (op) => await op.get(`/api/v2/files/${segment(op.uuid('fileUuid', 'File ID'))}`)),
	fileGetByPath: json(
		async (op) => await op.get('/api/v2/files/by-path', { path: op.required('agentPath', 'Path', 2048) }),
	),
	fileDownload: downloadFile,
	fileUpdate: json(async (op) => {
		const fileId = op.uuid('fileUuid', 'File ID');
		const name = op.text('newName', 'New Name', 1024).trim();
		const folder = op.text('newFolder', 'New Folder', 2048).trim();
		if (!name && !folder) throw op.error('Provide New Name, New Folder, or both');
		const response = await op.call({
			method: 'PATCH',
			path: `/api/v2/files/${segment(fileId)}`,
			body: { ...(name ? { name } : {}), ...(folder ? { folder } : {}) },
		});
		return response.body;
	}),
	fileDelete: json(async (op) => await remove(op, `/api/v2/files/${segment(op.uuid('fileUuid', 'File ID'))}`)),
	folderCreate: json(async (op) => await op.post('/api/v2/folders', { path: op.required('agentPath', 'Path', 2048) })),
	folderDelete: json(
		async (op) => await remove(op, '/api/v2/folders', { path: op.required('agentPath', 'Path', 2048) }),
	),

	// The key's external/ folder
	externalUpload: upload('/api/v1/upload', () => ({})),
	externalVectorize: json(
		async (op) => await op.upload('/api/v1/external/vectorize', { file: await op.file(op.required('binaryFile', 'Binary File')) }),
	),
	externalDocumentGet: json(
		async (op) => await op.get(`/api/v1/external/documents/${op.integer('fileId', 'File ID', 1)}`),
	),
	externalDocumentsList: json(async (op) => await op.get('/api/v1/external/list-documents')),

	// Chat with the agent (Agent API v2)
	chatCreate: json(chat.createSession),
	chatSend: json(chat.sendMessage),
	chatWait: json(chat.waitForAnswer),
	chatAnswerQuestion: json(chat.answerQuestion),
	chatRejectQuestion: json(chat.rejectQuestion),
	chatCancel: json(chat.cancelTurn),
	chatGet: json(async (op) => await op.get(chat.sessionPath(op.uuid('sessionId', 'Session ID')))),
	chatList: listPage('/api/v2/chat-sessions/'),
	chatRename: json(async (op) => {
		const path = chat.sessionPath(op.uuid('sessionId', 'Session ID'));
		return (await op.call({ method: 'PATCH', path, body: { title: op.required('title', 'Title', 200) } })).body;
	}),
	chatDelete: json(async (op) => await remove(op, chat.sessionPath(op.uuid('sessionId', 'Session ID')))),
	chatFiles: json(async (op) => {
		const turnId = op.optionalUuid('turnId', 'Turn ID');
		const path = `${chat.sessionPath(op.uuid('sessionId', 'Session ID'))}/files`;
		return await op.get(path, turnId ? { turn_id: turnId } : undefined);
	}),
	skillList: json(async (op) => {
		const query = op.text('skillQuery', 'Skill Query', 1024).trim();
		return await op.get('/api/v2/skills', {
			...(query ? { query } : {}),
			offset: op.integer('offset', 'Offset', 0),
			count: op.integer('count', 'Count', 1, 100),
		});
	}),

	// Tools
	toolList: json(async (op) => await op.get('/api/v1/tool-api')),
	toolInfo: json(async (op) => await op.get(`${toolPath(op)}/info`)),
	toolRun: json(async (op) => {
		const created = await op.post(toolPath(op), { inputs: op.jsonObject('toolInputsJson', 'Inputs') });
		return await finish(op, created, 'run_id', (id) => toolRunPoll(op, op.required('toolId', 'Tool ID'), id));
	}),
	toolRunGet: json(async (op) => {
		const runId = op.uuid('runId', 'Run ID');
		if (op.bool('waitForCompletion')) {
			return await waitUntilDone(op, toolRunPoll(op, op.required('toolId', 'Tool ID'), runId));
		}
		return await op.get(`${toolPath(op)}/runs/${segment(runId)}`);
	}),
	toolRunCancel: json(async (op) => await op.post(`${toolPath(op)}/runs/${segment(op.uuid('runId', 'Run ID'))}:cancel`, {})),

	// Agent v1, no longer documented
	agentPollCreate: submit('/api/v1/agent/poll', (op) => ({
		messages: op.jsonArray('messagesJson', 'Messages'),
		...legacyAgentBody(op),
	})),
	agentPollGet: readRequest('/api/v1/agent/poll'),
	agentWebhook: webhook('/api/v1/agent', legacyAgentBody),

	// Answering
	answerPollCreate: submit('/api/v1/answer/poll', answerBody),
	answerPollGet: readRequest('/api/v1/answer/poll'),
	answerWebhook: webhook('/api/v1/answer', answerBody),

	// OCR, transcription and text processing
	ocrPollCreate: json(async (op) => {
		const path = '/api/v1/ocr/poll';
		const created = await op.upload(path, { file: await op.file(op.required('binaryFile', 'Binary File')) });
		return await finish(op, created, 'request_id', (id) => requestPoll(path, id));
	}),
	ocrPollGet: readRequest('/api/v1/ocr/poll'),
	transcriptionPollCreate: json(async (op) => {
		const path = '/api/v1/transcription/poll';
		const file = await op.file(op.required('binaryFile', 'Binary File'), MAX_RECORDING_BYTES);
		return await finish(op, await op.upload(path, { file }), 'request_id', (id) => requestPoll(path, id));
	}),
	transcriptionPollGet: readRequest('/api/v1/transcription/poll'),
	anonymization: json(
		async (op) =>
			await op.post('/api/v1/anonymization', {
				...textBody(op),
				threshold: op.number('threshold', 'Threshold', 0, 1),
				include_lemmas: op.bool('includeLemmas'),
			}),
	),
	docVerificationPollCreate: submit('/api/v1/doc-verification/poll', docVerificationBody),
	docVerificationPollGet: readRequest('/api/v1/doc-verification/poll'),

	// Contract analysis
	abusivityPollCreate: submit('/api/v1/abusivity/poll', textBody),
	abusivityPollGet: readRequest('/api/v1/abusivity/poll'),
	abusivityWebhook: webhook('/api/v1/abusivity', textBody),
	thesesAnalysisPollCreate: submit('/api/v1/theses-analysis/poll', textBody),
	thesesAnalysisPollGet: readRequest('/api/v1/theses-analysis/poll'),
	thesesAnalysisWebhook: webhook('/api/v1/theses-analysis', textBody),
	alignmentPollCreate: submit('/api/v1/alignment/poll', alignmentBody),
	alignmentPollGet: readRequest('/api/v1/alignment/poll'),
	alignmentWebhook: webhook('/api/v1/alignment', alignmentBody),
	alignmentRuleExtraction: json(async (op) => await op.post('/api/v1/alignment/rule-extraction', textBody(op))),
	ruleAnalysisPollCreate: submit('/api/v1/rule-analysis/poll', ruleAnalysisBody),
	ruleAnalysisPollGet: readRequest('/api/v1/rule-analysis/poll'),

	// Company registry
	krsLookup: json(async (op) => await op.get('/api/v1/krs', { krs: krsNumber(op) })),
	krsLookupByNip: json(async (op) => {
		const nip = op.required('nip', 'NIP', 32).replace(/[\s-]/g, '');
		if (!/^\d{10}$/.test(nip)) throw op.error('NIP must contain exactly 10 digits');
		return await op.get('/api/v1/krs', { nip });
	}),
	krsTextAnalysis: json(async (op) => {
		const filePath = op.text('filePath', 'File Path', 2048);
		return await op.post('/api/v1/krs-text-analysis', { ...textBody(op), filePath: filePath || null });
	}),
	krsAgreement: json(async (op) => await op.get('/api/v1/krs-agreement', { krs: krsNumber(op) })),
};
