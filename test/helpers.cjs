// Runs the built node in n8n's real execution context against a local stand-in for the API.
const http = require('node:http');
const { Workflow } = require('n8n-workflow');
const { ExecuteContext } = require('n8n-core');
const { GaiusLex } = require('../dist');

const API_KEY = 'test-key';

/** `routes` maps "METHOD /path" to a list of responses; the last one is repeated. */
async function startApi(routes) {
	const requests = [];
	const server = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => {
			const url = new URL(req.url, 'http://localhost');
			const raw = Buffer.concat(chunks).toString('utf8');
			const isJson = (req.headers['content-type'] ?? '').includes('application/json');
			const key = `${req.method} ${url.pathname}`;
			requests.push({ key, query: url.searchParams, headers: req.headers, raw, body: isJson && raw ? JSON.parse(raw) : undefined });

			const responses = routes[key];
			const next = responses?.length > 1 ? responses.shift() : responses?.[0];
			if (next?.drop) return req.socket.destroy();
			const { status = 200, body, headers = {} } = next ?? { status: 404, body: { detail: `No route for ${key}` } };
			const isBuffer = Buffer.isBuffer(body);
			res.writeHead(status, { ...(body === undefined || isBuffer ? {} : { 'Content-Type': 'application/json' }), ...headers });
			res.end(body === undefined || isBuffer ? body : JSON.stringify(body));
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	return {
		requests,
		baseUrl: `http://127.0.0.1:${server.address().port}`,
		count: (key) => requests.filter((request) => request.key === key).length,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
}

async function runNode(api, parameters, { typeVersion = 1.1, items = [{ json: {} }], continueOnFail = false, abortSignal } = {}) {
	const nodeType = new GaiusLex();
	const nodeTypes = { getByNameAndVersion: () => nodeType, getByName: () => nodeType, getKnownTypes: () => ({}) };
	const node = {
		id: '1',
		name: 'Gaius-Lex',
		type: 'gaiusLex',
		typeVersion,
		position: [0, 0],
		parameters,
		credentials: { gaiusLexApi: { id: '1', name: 'test' } },
		...(continueOnFail ? { onError: 'continueRegularOutput' } : {}),
	};
	const workflow = new Workflow({ id: '1', nodes: [node], connections: {}, active: false, nodeTypes });
	const additionalData = {
		credentialsHelper: { getDecrypted: async () => ({ baseUrl: api.baseUrl, apiKey: API_KEY }) },
	};
	const inputData = { main: [items] };
	const context = new ExecuteContext(
		workflow,
		workflow.getNode(node.name),
		additionalData,
		'manual',
		{ resultData: { runData: {} } },
		0,
		items,
		inputData,
		{ node, data: inputData, source: null },
		[],
		abortSignal,
	);
	const [output] = await nodeType.execute.call(context);
	return output;
}

const binaryItem = (files) => ({
	json: {},
	binary: Object.fromEntries(
		Object.entries(files).map(([field, [fileName, content]]) => [
			field,
			{ data: Buffer.from(content).toString('base64'), fileName, mimeType: 'text/plain' },
		]),
	),
});

module.exports = { API_KEY, binaryItem, runNode, startApi };
